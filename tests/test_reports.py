"""Offline tests, including two spawned ASGI servers on loopback."""

import json as json_module
import multiprocessing
import os
import socket
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from pathlib import Path
from threading import Lock
from types import SimpleNamespace
from unittest.mock import Mock, patch

import httpx
import uvicorn
from fastapi.testclient import TestClient

from backend.agent import RouteAgent
from backend.main import app
from backend import reports as reports_module
from backend.reports import (ACTIVE_LUA, RESOLVE_LUA, ResolveReportRequest, EPOCH, LIMIT, REGISTER_LUA, UNVERIFIED, MemoryStore, SQLiteStore,
                             RateLimited, ReportRequest, StoreUnavailable, UpstashRedisStore, get_store, reports_disabled)
from backend.tools import ToolExecutor

START = datetime(2026, 12, 17, 3, tzinfo=UTC)
NODE = dict(target_type="node", target_id="engineering1Elevator", reason="고장")
EDGE = dict(target_type="edge", target_id="engineering1F1HallToElevator", reason="폐쇄")
ROUTE = dict(start_node_id="engineering1F2Hall", end_node_id="engineering1F4Hall",
             exclude_conditions=["stair"])


def serve(sock, path, minute):
    with patch.dict(os.environ, {"DANGIL_ENV": "production", "DANGIL_REPORTS_DB": str(path)}, clear=True):
        server = uvicorn.Server(uvicorn.Config(app, log_level="error", lifespan="off"))
        with patch("backend.reports.utc_now", new=lambda: START + timedelta(minutes=minute.value)):
            server.run(sockets=[sock])


class LifecycleChecks:
    def test_history_boundaries_and_resolution(self):
        first = self.post()
        self.assertEqual(first["retained_until"], "2026-12-18T03:00:00Z")
        self.now += timedelta(hours=2)
        self.assertEqual(self.store.active(), [])
        self.assertEqual(self.store.recent()[0].status, "advisory")
        reply = self.client.post("/api/reports/resolve", json=NODE)
        resolved = dict(first, status="resolved", resolved_at=first["expires_at"])
        self.assertEqual(reply.json(), [resolved])
        self.now = START + timedelta(hours=24) - timedelta(milliseconds=1)
        self.assertEqual(self.client.get("/api/blocks").json(), [resolved])
        self.now += timedelta(milliseconds=1)
        self.assertEqual(self.store.recent(), [])
        self.assertEqual(self.client.post("/api/reports/resolve", json=NODE).status_code, 404)

    def test_resolve_by_reason_all_and_reregister(self):
        path = "/api/reports/resolve"
        target = dict(target_type="node", target_id=NODE["target_id"])
        self.assertEqual(self.client.post(path, json=dict(target, target_id="missing")).status_code, 400)
        self.assertEqual(self.client.post(path, json=target).json()["detail"]["code"], "report_not_found")
        original = self.client.post("/api/routes", json=ROUTE).json()
        first = self.post()
        self.post(dict(NODE, reason="공사"))
        self.post(dict(NODE, reason="침수"))
        self.now += timedelta(minutes=5)
        self.assertNotEqual(self.client.post("/api/routes", json=ROUTE).json(), original)
        one, = self.client.post(path, json=NODE).json()
        self.assertEqual(one["id"], first["id"])
        self.assertEqual(self.client.post(path, json=NODE).status_code, 404)
        self.assertEqual(len(self.store.active()), 2)
        many = self.client.post(path, json=target).json()
        self.assertEqual({r["reason"] for r in many}, {"공사", "침수"})
        self.assertEqual(self.client.post("/api/routes", json=ROUTE).json(), original)
        fresh = self.post()
        self.assertNotEqual(first["id"], fresh["id"])
        self.assertEqual(fresh["expires_at"], "2026-12-17T05:05:00Z")
        self.assertEqual(self.store.active()[0].id, fresh["id"])

    def test_register_and_resolve_share_limit_including_misses(self):
        path = "/api/reports/resolve"
        for _ in range(LIMIT - 1):
            self.post()
        self.assertEqual(self.client.post(path, json=EDGE).status_code, 404)
        response = self.client.post(path, json=NODE)
        self.assertEqual((response.status_code, response.headers["Retry-After"]), (429, "60"))
        self.now += timedelta(minutes=1)
        self.assertEqual(self.client.post(path, json=NODE).status_code, 200)


class ReportTests(LifecycleChecks, unittest.TestCase):
    def setUp(self):
        self.now = START
        self.store = MemoryStore(lambda: self.now)
        self.addCleanup(self.store.db.close)
        for name in ("backend.main.get_store", "backend.tools.get_store"):
            self.enterContext(patch(name, return_value=self.store))
        self.client = self.enterContext(TestClient(app))

    def post(self, body=NODE):
        response = self.client.post("/api/reports", json=body)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def test_legacy_payload_keeps_original_expiry(self):
        report = self.post()
        for field in ("retained_until", "resolved_at", "status"):
            del report[field]
        with self.store.db as db:
            db.execute("UPDATE reports SET expires=?, payload=?",
                       ((START + timedelta(hours=2)).isoformat(), json_module.dumps(report)))
        legacy, = self.store.active()
        self.assertEqual(legacy.retained_until, legacy.expires_at)
        self.now += timedelta(hours=2)
        self.assertEqual(self.store.recent(), [])

    def test_server_clock_dedup_and_independent_expiry(self):
        first = self.post()
        self.assertEqual(first["reported_at"], "2026-12-17T03:00:00Z")
        self.assertEqual(first["expires_at"], "2026-12-17T05:00:00Z")
        self.now += timedelta(minutes=119)
        self.assertEqual(self.post(), first)
        second = self.post(dict(NODE, reason="공사"))
        self.assertEqual(self.client.get("/api/blocks").json(), [first, second])
        self.now += timedelta(minutes=1)
        self.assertEqual(self.client.get("/api/blocks?active_only=true").json(), [second])
        self.assertEqual(self.client.get("/api/blocks").json(), [dict(first, status="advisory"), second])
        self.assertNotEqual(self.post()["id"], first["id"])

    def test_invalid_targets_reasons_and_time_injection(self):
        for changes, status in [
            ({"target_id": "missing"}, 400), ({"target_type": "edge"}, 400),
            ({"target_type": "building"}, 422), ({"reason": "unknown"}, 422),
            ({"reported_at": START.isoformat()}, 422), ({"expires_at": START.isoformat()}, 422),
        ]:
            self.assertEqual(self.client.post("/api/reports", json=NODE | changes).status_code, status)
        self.assertEqual(self.client.get("/api/blocks").json(), [])
        self.now = START.replace(tzinfo=None)
        self.assertEqual(self.client.post("/api/reports", json=NODE).status_code, 503)

    def test_limit_counts_duplicates_and_recovers(self):
        for _ in range(LIMIT):
            self.post()
        response = self.client.post("/api/reports", json=EDGE, headers={"X-Forwarded-For": "fake"})
        self.assertEqual(response.status_code, 429)
        self.now += timedelta(seconds=60)
        self.post(EDGE)

    def test_every_floor_and_gemini_tool_respect_live_clock(self):
        self.post()
        executor = ToolExecutor()
        for floor in range(1, 6):
            args = dict(start_node_id=f"engineering1F{floor}Hall", end_node_id=NODE["target_id"],
                        departure_at="2030-01-01T00:00:00Z", allow_exceptions=True)
            executor.known_node_ids.update([args["start_node_id"], args["end_node_id"]])
            chat = executor.execute("find_route", args)
            direct = self.client.post("/api/routes", json=args).json()
            for result in (chat, direct):
                self.assertEqual(result["status"], "no_route")
                self.assertEqual(result["bypassed_reasons"][0]["reason"], "고장")
        self.now += timedelta(hours=2)
        self.assertEqual(executor.execute("find_route", args)["status"], "ok")

    def test_storage_failure_is_explicit_and_recovers(self):
        report = self.post(EDGE)
        with patch.object(self.store, "connection", side_effect=StoreUnavailable):
            for response in (self.client.get("/api/blocks"), self.client.post("/api/reports", json=NODE),
                             self.client.post("/api/routes", json=ROUTE)):
                self.assertEqual(response.status_code, 503)
                self.assertEqual(response.json()["detail"]["code"], "reports_unavailable")
            executor = ToolExecutor()
            executor.known_node_ids.update([ROUTE["start_node_id"], ROUTE["end_node_id"]])
            with self.assertRaises(StoreUnavailable):
                executor.execute("find_route", ROUTE)
        self.assertEqual(self.client.get("/api/blocks").json(), [report])
        for start, end in (("engineering1F1Hall", NODE["target_id"]), (NODE["target_id"], "engineering1F1Hall")):
            route = self.client.post("/api/routes", json=dict(start_node_id=start, end_node_id=end)).json()
            self.assertNotIn(EDGE["target_id"], [edge["id"] for edge in route["edges"]])
            self.assertIn("폐쇄", [r["reason"] for r in route["bypassed_reasons"]])

    def test_production_does_not_fall_back(self):
        for env in ({"VERCEL": "1"}, {"DANGIL_ENV": "production"}, {"DANGIL_REPORTS_DB": "relative"}):
            with patch.dict(os.environ, env, clear=True), self.assertRaises(StoreUnavailable):
                get_store()


class VercelTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, {"VERCEL": "1"}, clear=True))
        self.client = self.enterContext(TestClient(app))
        self.args = dict(start_node_id="bearStatue", end_node_id="libraryEntranceF3", metric="distance")

    def chat(self, blocked=()):
        def fake_chat(request):
            executor = ToolExecutor()
            executor.known_node_ids.update(["bearStatue", "libraryEntranceF3"])
            client = Mock()
            call = SimpleNamespace(name="find_route", args=self.args, id="route")
            client.models.generate_content.side_effect = [
                SimpleNamespace(candidates=[SimpleNamespace(content=SimpleNamespace(parts=[
                    SimpleNamespace(function_call=fn, text="결과")
                ]))]) for fn in (call, None)
            ]
            return RouteAgent(client, "offline").chat(request, executor)

        with patch("backend.main.run_chat", side_effect=fake_chat):
            return self.client.post("/api/chat", json={"message": "최단거리", "excluded_edge_ids": list(blocked)})

    def test_unconfigured_routes_and_chat_keep_personal_blocks(self):
        self.assertEqual(self.client.get("/api/blocks").status_code, 503)
        self.assertEqual(self.client.post("/api/reports", json=NODE).status_code, 503)
        direct = self.client.post("/api/routes", json=self.args).raise_for_status().json()
        chat = self.chat().raise_for_status().json()
        self.assertEqual((direct["status"], chat["status"]), ("ok", "route"))
        blocked = [direct["edges"][0]["id"]]
        no_route = self.client.post("/api/routes", json=dict(self.args, excluded_edge_ids=blocked)).json()
        no_chat = self.chat(blocked).raise_for_status().json()
        self.assertEqual((no_route["status"], no_chat["status"]), ("no_route", "no_route"))
        for result in (direct, chat, chat["route"], no_route, no_chat):
            self.assertIs(result["reports_available"], False)
            self.assertIn(UNVERIFIED, result["message"])

    def test_invalid_configuration_never_disables_checks(self):
        for settings in ({"DANGIL_REPORTS_DB": "/tmp/db"}, {"DANGIL_REPORTS_URL": ""},
                         {"DANGIL_REPORTS_TOKEN": "test"}, {"DANGIL_REPORTS_URL": "http://example.invalid",
                                                            "DANGIL_REPORTS_TOKEN": "test"}):
            with patch.dict(os.environ, settings):
                self.assertEqual(self.client.post("/api/routes", json=self.args).status_code, 503)

    def test_configured_remote_failure_and_recovery(self):
        os.environ.update(DANGIL_REPORTS_URL="https://store.invalid", DANGIL_REPORTS_TOKEN="offline")
        with patch("backend.reports.httpx.request") as send:
            send.side_effect = httpx.ReadTimeout("offline")
            for response in (self.client.get("/api/blocks"), self.client.post("/api/reports", json=NODE),
                             self.client.post("/api/routes", json=self.args), self.chat()):
                self.assertEqual(response.status_code, 503)
                self.assertEqual(response.json()["detail"]["code"], "reports_unavailable")
            send.side_effect = None
            send.return_value = httpx.Response(200, json={"unexpected": True})
            self.assertEqual(self.client.post("/api/routes", json=self.args).status_code, 503)
            send.return_value = httpx.Response(429)
            self.assertEqual(self.client.post("/api/reports", json=NODE).status_code, 429)
            report = dict(NODE, id="example", reported_at=START.isoformat(),
                          expires_at=(START + timedelta(hours=2)).isoformat())
            send.return_value = httpx.Response(200, json=report)
            self.assertEqual(self.client.post("/api/reports", json=NODE).json()["id"], "example")
            self.assertEqual(str(send.call_args.args[1]), "https://store.invalid/api/reports")
            self.assertEqual(send.call_args.kwargs["headers"]["Authorization"], "Bearer offline")
            send.return_value = httpx.Response(200, json=[report])
            direct = self.client.post("/api/routes", json=ROUTE).raise_for_status().json()
            self.assertTrue(direct["reports_available"])
            self.assertIn("고장", [r["reason"] for r in direct["bypassed_reasons"]])
            self.assertTrue(self.chat().raise_for_status().json()["reports_available"])

    def test_remote_history_active_and_resolution_validation(self):
        os.environ.update(DANGIL_REPORTS_URL="https://store.invalid", DANGIL_REPORTS_TOKEN="offline")
        store = get_store()
        request = ResolveReportRequest(**NODE)
        report = dict(NODE, id="remote", reported_at=START.isoformat(),
                      expires_at=(START + timedelta(hours=2)).isoformat())
        resolved = dict(report, resolved_at=START.isoformat(), status="resolved")
        with patch("backend.reports.httpx.request") as send:
            send.return_value = httpx.Response(200, json=[report])
            for method, suffix in [(store.recent, ""), (store.active, "?active_only=true")]:
                self.assertEqual(method()[0].id, "remote")
                self.assertEqual(str(send.call_args.args[1]), "https://store.invalid/api/blocks" + suffix)
            send.return_value = httpx.Response(200, json=[resolved])
            self.assertEqual(store.resolve(request, "client")[0].status, "resolved")
            self.assertEqual(str(send.call_args.args[1]), "https://store.invalid/api/reports/resolve")
            for payload in ([], [report], [dict(resolved, target_id="x")], [dict(resolved, reason="공사")]):
                send.return_value = httpx.Response(200, json=payload)
                with self.assertRaises(StoreUnavailable):
                    store.resolve(request, "client")
            for status, expected in [(404, 404), (429, 429), (500, 503)]:
                send.return_value = httpx.Response(status)
                self.assertEqual(self.client.post("/api/reports/resolve", json=NODE).status_code, expected)

    def test_origin_requires_authentication(self):
        path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "origin.sqlite"
        path.touch()
        with patch.dict(os.environ, {"DANGIL_REPORTS_DB": str(path),
                                     "DANGIL_REPORTS_ORIGIN_TOKEN": "offline"}, clear=True):
            self.assertEqual(self.client.get("/api/blocks").status_code, 401)
            self.assertEqual(self.client.post("/api/reports", json=NODE).status_code, 401)
            headers = {"Authorization": "Bearer offline", "X-Report-Client": "client1"}
            report = self.client.post("/api/reports", json=NODE, headers=headers).raise_for_status().json()
            self.assertEqual(self.client.get("/api/blocks", headers=headers).json(), [report])


class SharedTests(unittest.TestCase):
    def test_missing_file_fails_closed_and_reopens(self):
        path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "reports.sqlite"
        store = SQLiteStore(path)
        with self.assertRaises(StoreUnavailable):
            store.active()
        self.assertFalse(path.exists())
        path.touch()
        self.assertEqual(store.active(), [])

    def test_two_servers_share_expire_and_restore_route(self):
        ctx = multiprocessing.get_context("spawn")
        minute = ctx.Value("i", 0)
        path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "reports.sqlite"
        path.touch()
        clients = []
        for _ in range(2):
            sock = self.enterContext(socket.socket())
            sock.bind(("127.0.0.1", 0))
            sock.listen()
            process = ctx.Process(target=serve, args=(sock, path, minute))
            process.start()
            self.addCleanup(process.join, 5)
            self.addCleanup(process.terminate)
            clients.append(self.enterContext(httpx.Client(
                base_url=f"http://127.0.0.1:{sock.getsockname()[1]}", timeout=30, trust_env=False)))
        a, b = clients
        original = b.post("/api/routes", json=ROUTE).raise_for_status().json()
        self.assertIn(NODE["target_id"], [n["id"] for n in original["nodes"]])
        with ThreadPoolExecutor(max_workers=2) as pool:
            first, duplicate = pool.map(
                lambda client: client.post("/api/reports", json=NODE).raise_for_status().json(), clients)
        self.assertEqual(duplicate, first)
        minute.value = 119
        self.assertEqual(b.get("/api/blocks").json(), [first])
        detour = b.post("/api/routes", json=ROUTE).json()
        self.assertEqual(detour["status"], "ok")
        self.assertFalse(any(e["condition"] == "stair" for e in detour["edges"]))
        self.assertNotIn(NODE["target_id"], [n["id"] for n in detour["nodes"]])
        self.assertIn("고장", [r["reason"] for r in detour["bypassed_reasons"]])
        minute.value = 120
        for client in clients:
            self.assertEqual(client.get("/api/blocks?active_only=true").json(), [])
            self.assertEqual(client.get("/api/blocks").json(), [dict(first, status="advisory")])
            self.assertEqual(client.post("/api/routes", json=ROUTE).json(), original)

        self.assertEqual(a.post("/api/reports/resolve", json=NODE).status_code, 200)
        self.assertEqual(b.get("/api/blocks").json()[0]["status"], "resolved")
        minute.value = 1440
        self.assertEqual(b.get("/api/blocks").json(), [])


class FakeUpstash:
    """In-memory stand-in for the REST endpoint. It mirrors the Lua scripts in Python,
    so it checks the contract and key layout, not real Redis Lua compatibility."""

    def __init__(self):
        self.lock = Lock()
        self.hashes, self.zsets, self.calls = {}, {}, []
        self.fail = None

    def zrange(self, key, low=float("-inf"), high=float("inf")):
        z = self.zsets.get(key, {})
        return [m for m, s in sorted(z.items(), key=lambda i: (i[1], i[0])) if low <= s <= high]

    def purge(self, data, exp, block, resolved, now):
        for field in self.zrange(exp, high=now):
            self.hashes.get(data, {}).pop(field, None)
            self.hashes.get(resolved, {}).pop(field, None)
            self.zsets.get(block, {}).pop(field, None)
            del self.zsets[exp][field]
        for field in self.zrange(block, high=now):
            del self.zsets[block][field]

    def post(self, url, headers=None, json=None, **kwargs):
        self.calls.append((url, headers, json, kwargs))
        if self.fail:
            return self.fail() if callable(self.fail) else self.fail
        _, script, numkeys, *rest = json
        keys, args = rest[:numkeys], rest[numkeys:]
        with self.lock:
            data, exp, block, resolved = keys[:4]
            now = int(args[0])
            self.purge(data, exp, block, resolved, now)
            stamps = self.hashes.setdefault(resolved, {})
            blocks = self.zsets.setdefault(block, {})
            if script == ACTIVE_LUA:
                out = []
                for field in self.zrange(exp):
                    if field not in self.hashes.get(data, {}):
                        return httpx.Response(400, json={"error": "missing report payload"})
                    out.append([field, str(self.zsets[exp][field]), self.hashes[data][field], stamps.get(field, '')])
                return httpx.Response(200, json={"result": out})
            assert script in (REGISTER_LUA, RESOLVE_LUA)
            attempts = self.zsets.setdefault(keys[4], {})
            for member in self.zrange(keys[4], high=now - int(args[4])):
                del attempts[member]
            if len(attempts) >= int(args[3]):
                return httpx.Response(200, json={"result": "RATE_LIMITED"})
            attempts[args[1]] = now
            hashed = self.hashes.setdefault(data, {})
            if script == RESOLVE_LUA:
                out = []
                for field in args[5:]:
                    if field in hashed and field not in stamps:
                        blocks.pop(field, None)
                        stamps[field] = args[2]
                        out.append([field, hashed[field], args[2]])
                return httpx.Response(200, json={"result": out})
            field = args[2]
            if field not in blocks or field in stamps:
                hashed[field] = args[5]
                stamps.pop(field, None)
                self.zsets.setdefault(exp, {})[field] = int(args[6])
                blocks[field] = int(args[7])
            return httpx.Response(200, json={"result": hashed.get(field)})


URL, TOKEN, PROD = "https://store.example.org", "offline-token", "dangil:production:"


class ConfigTests(unittest.TestCase):
    base = {"UPSTASH_REDIS_REST_URL": URL, "UPSTASH_REDIS_REST_TOKEN": TOKEN,
            "VERCEL": "1", "VERCEL_ENV": "production"}

    def prefix(self, **changes):
        env = {k: v for k, v in (self.base | changes).items() if v is not None}
        with patch.dict(os.environ, env, clear=True):
            return get_store().prefix

    def unavailable(self, **changes):
        env = {k: v for k, v in (self.base | changes).items() if v is not None}
        with patch.dict(os.environ, env, clear=True):
            self.assertFalse(reports_disabled())
            with self.assertRaises(StoreUnavailable):
                get_store()

    def test_disabled_only_when_vercel_and_nothing_configured(self):
        with patch.dict(os.environ, {"VERCEL": "1"}, clear=True):
            self.assertTrue(reports_disabled())
        for key in ("DANGIL_REPORTS_DB", "DANGIL_REPORTS_URL", "DANGIL_REPORTS_TOKEN",
                    "DANGIL_REPORTS_ORIGIN_TOKEN", "UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN"):
            with patch.dict(os.environ, {"VERCEL": "1", key: ""}, clear=True):
                self.assertFalse(reports_disabled())
        with patch.dict(os.environ, {}, clear=True):
            self.assertFalse(reports_disabled())

    def test_incomplete_empty_invalid_and_conflicting_settings(self):
        for key in ("UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN"):
            self.unavailable(**{key: None})
            self.unavailable(**{key: ""})
        for url in ("http://store.example.org", "https://store.example.org/path", "https://store.example.org/x/",
                    "https://store.example.org?a=1", "https://store.example.org/?", "https://store.example.org#f",
                    "https://user@store.example.org", "https://user:pw@store.example.org", "https:///",
                    "https://store.example.org:bad", "store.example.org"):
            self.unavailable(UPSTASH_REDIS_REST_URL=url)
        for token in ("a b", " token", "tok\nen", "tok\x01en", "tok\ten"):
            self.unavailable(UPSTASH_REDIS_REST_TOKEN=token)
        for key in ("DANGIL_REPORTS_DB", "DANGIL_REPORTS_URL", "DANGIL_REPORTS_TOKEN",
                    "DANGIL_REPORTS_ORIGIN_TOKEN"):
            self.unavailable(**{key: "x"})
            self.unavailable(**{key: ""})

    def test_environment_never_falls_back(self):
        for changes in ({"VERCEL_ENV": None}, {"VERCEL_ENV": "development"}, {"VERCEL_ENV": "other"},
                        {"VERCEL": None, "VERCEL_ENV": None}, {"VERCEL_ENV": "preview"},
                        {"VERCEL_ENV": "preview", "VERCEL_GIT_COMMIT_REF": ""},
                        *({"VERCEL_ENV": "preview", "VERCEL_GIT_COMMIT_REF": ref}
                          for ref in ("   ", "a b", "a\nb")),
                        {"VERCEL_ENV": "development", "VERCEL_GIT_COMMIT_REF": "minjun"}):
            self.unavailable(**changes)

    def test_prefixes(self):
        self.assertEqual(self.prefix(), PROD)
        self.assertEqual(self.prefix(UPSTASH_REDIS_REST_URL=URL + "/"), PROD)
        preview = dict(VERCEL_ENV="preview")
        self.assertEqual(self.prefix(**preview, VERCEL_GIT_COMMIT_REF="minjun"), "dangil:preview:minjun:")
        self.assertEqual(self.prefix(**preview, VERCEL_GIT_COMMIT_REF="feature-1"), "dangil:preview:feature-1:")
        slash = self.prefix(**preview, VERCEL_GIT_COMMIT_REF="feature/one")
        other = self.prefix(**preview, VERCEL_GIT_COMMIT_REF="feature/two")
        self.assertRegex(slash, r"^dangil:preview:ref:[0-9a-f]{16}:$")
        self.assertEqual(len({slash, other, PROD, "dangil:preview:minjun:", "dangil:preview:feature-1:"}), 5)


class UpstashTests(LifecycleChecks, unittest.TestCase):
    def setUp(self):
        self.now = START
        self.fake = FakeUpstash()
        self.enterContext(patch("backend.reports.httpx.post", side_effect=self.fake.post))
        self.store = self.new(PROD)
        for name in ("backend.main.get_store", "backend.tools.get_store"):
            self.enterContext(patch(name, side_effect=lambda: self.store))
        self.client = self.enterContext(TestClient(app))

    def new(self, prefix):
        return UpstashRedisStore(URL + "/", TOKEN, prefix, lambda: self.now)

    def post(self, body=NODE):
        response = self.client.post("/api/reports", json=body)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def test_dedup_and_boundaries(self):
        first = self.post()
        self.assertEqual(first["expires_at"], "2026-12-17T05:00:00Z")
        self.now += timedelta(minutes=119, seconds=59)
        self.assertEqual(self.post(), first)
        second = self.post(dict(NODE, reason="공사"))
        self.assertEqual(self.client.get("/api/blocks").json(), [first, second])
        self.now = START + timedelta(hours=2)
        self.assertEqual(self.client.get("/api/blocks?active_only=true").json(), [second])
        self.assertEqual(self.client.get("/api/blocks").json(), [dict(first, status="advisory"), second])
        self.assertNotEqual(self.post()["id"], first["id"])
        self.now = START + timedelta(hours=2, minutes=1) - timedelta(milliseconds=1)
        self.assertEqual(len(self.client.get("/api/blocks").json()), 2)

    def test_limit_counts_duplicates_and_recovers(self):
        for _ in range(LIMIT):
            self.post()
        self.now += timedelta(seconds=59)
        response = self.client.post("/api/reports", json=EDGE)
        self.assertEqual((response.status_code, response.headers["Retry-After"]), (429, "60"))
        self.assertEqual(len(self.client.get("/api/blocks").json()), 1)
        self.now = START + timedelta(seconds=60)
        self.post(EDGE)

    def test_naive_clock_is_unavailable(self):
        self.now = START.replace(tzinfo=None)
        self.assertEqual(self.client.post("/api/reports", json=NODE).status_code, 503)
        self.assertEqual(self.client.get("/api/blocks").status_code, 503)
        self.assertEqual(self.fake.calls, [])

    def test_one_eval_per_operation_and_request_shape(self):
        self.post()
        self.client.get("/api/blocks")
        self.client.post("/api/reports/resolve", json=NODE)
        self.assertEqual(len(self.fake.calls), 3)
        for (url, headers, command, kwargs), script in zip(self.fake.calls, (REGISTER_LUA, ACTIVE_LUA, RESOLVE_LUA)):
            self.assertEqual(command[3:7], [PROD + "reports:" + k for k in ("data", "exp", "block", "resolved")])
            self.assertEqual(command[2], 4 if script == ACTIVE_LUA else 5)
            self.assertNotIn("cjson", script)
            self.assertEqual(url, URL + "/")
            self.assertEqual(command[:2], ["EVAL", script])
            self.assertEqual(headers, {"Authorization": f"Bearer {TOKEN}", "Content-Type": "application/json",
                                       "Cache-Control": "no-store"})
            self.assertEqual((kwargs["timeout"], kwargs["follow_redirects"], kwargs["trust_env"]), (3, False, False))
            self.assertTrue(all(k.startswith(PROD) for k in command[3:3 + command[2]]))

    def test_client_address_is_hashed(self):
        self.client.post("/api/reports", json=NODE, headers={"X-Forwarded-For": "203.0.113.9"})
        text = repr(self.fake.calls) + repr(self.fake.zsets) + repr(self.fake.hashes)
        self.assertNotIn("testclient", text)
        self.assertNotIn("203.0.113.9", text)
        self.assertEqual(len([k for k in self.fake.zsets if k.startswith(PROD + "attempts:")]), 1)

    def test_failures_are_never_empty_lists(self):
        report = self.post()
        good = json_module.dumps(report, ensure_ascii=False)
        cases = [httpx.Response(code, json={"result": []}) for code in (401, 403, 429, 500)]
        cases += [httpx.Response(200, json={"error": "boom", "result": []}), httpx.Response(200, content=b"{"),
                  httpx.Response(200, json=[]), httpx.Response(200, json={}),
                  httpx.Response(200, json={"result": "x"}), httpx.Response(200, json={"result": [1]}), httpx.Response(200, json={"result": [["a", "1"]]}),
                  httpx.Response(200, json={"result": ["{}"]}), httpx.Response(200, json={"result": None})]
        for fail in cases + [lambda: (_ for _ in ()).throw(httpx.ReadTimeout("offline"))]:
            self.fake.fail = fail
            self.assertEqual(self.client.get("/api/blocks").status_code, 503)
        self.fake.fail = httpx.Response(200, json={"result": ["{}"]})
        self.assertEqual(self.client.post("/api/reports", json=NODE).status_code, 503)
        self.fake.fail = httpx.Response(200, json={"result": good.replace("고장", "공사")})
        self.assertEqual(self.client.post("/api/reports", json=NODE).status_code, 503)
        self.fake.fail = None
        self.assertEqual(self.client.get("/api/blocks").json(), [report])

    def test_inconsistent_active_data_is_unavailable(self):
        report = self.post()
        data, exp = PROD + "reports:data", PROD + "reports:exp"
        field, payload = next(iter(self.fake.hashes[data].items()))
        score = self.fake.zsets[exp][field]

        def check(payload=payload, score=score, field=field):
            self.fake.hashes[data] = {field: payload}
            self.fake.zsets[exp] = {field: score}
            response = self.client.get("/api/blocks")
            self.assertEqual((response.status_code, response.json()["detail"]["code"]),
                             (503, "reports_unavailable"))

        check(payload=payload.replace(NODE["target_id"], "other"))
        check(payload=payload.replace(NODE["reason"], "공사"))
        check(score=score + 1)
        for stamp in ("bad", "2026-12-17T03:00:00", "2026-12-18T03:00:00Z"):
            self.fake.hashes[PROD + "reports:resolved"] = {field: stamp}
            check()
        self.fake.hashes[PROD + "reports:resolved"].clear()
        self.fake.fail = httpx.Response(200, json={"result": [[field, "abc", payload, ""]]})
        self.assertEqual(self.client.get("/api/blocks").status_code, 503)
        self.fake.fail = None
        self.fake.hashes[data] = {field: payload}
        self.fake.zsets[exp] = {field: score}
        self.assertEqual(self.client.get("/api/blocks").json(), [report])
        # Payload and score agree but are already expired relative to the clock.
        stale = json_module.dumps(dict(report, expires_at="2026-12-17T02:59:59Z", retained_until="2026-12-17T02:59:59Z"), ensure_ascii=False)
        stale_score = (START - EPOCH) // timedelta(milliseconds=1) - 1000
        self.fake.fail = httpx.Response(200, json={"result": [[field, str(stale_score), stale, ""]]})
        self.assertEqual(self.client.get("/api/blocks").status_code, 503)

    def test_legacy_redis_row_uses_original_score(self):
        report = self.post()
        for key in ("retained_until", "resolved_at", "status"):
            del report[key]
        data = self.fake.hashes[PROD + "reports:data"]
        field, = data
        data[field] = json_module.dumps(report)
        self.fake.zsets[PROD + "reports:exp"] = self.fake.zsets.pop(PROD + "reports:block")
        legacy, = self.store.active()
        self.assertEqual(legacy.retained_until, legacy.expires_at)
        self.now += timedelta(hours=2)
        self.assertEqual(self.store.recent(), [])

    def test_register_returns_expired_payload_is_unavailable(self):
        report = self.post()
        stale = dict(report, expires_at="2026-12-17T03:00:00Z")
        self.fake.fail = httpx.Response(200, json={"result": json_module.dumps(stale, ensure_ascii=False)})
        self.assertEqual(self.client.post("/api/reports", json=NODE).status_code, 503)

    def test_member_without_payload_is_unavailable(self):
        self.post()
        self.fake.hashes[PROD + "reports:data"].clear()
        response = self.client.get("/api/blocks")
        self.assertEqual((response.status_code, response.json()["detail"]["code"]), (503, "reports_unavailable"))

    def test_prefixes_are_isolated(self):
        preview = self.new("dangil:preview:minjun:")
        for _ in range(LIMIT):
            self.store.register(ReportRequest(**NODE), "client")
        with self.assertRaises(RateLimited):
            self.store.register(ReportRequest(**NODE), "client")
        report = preview.register(ReportRequest(**NODE), "client")
        self.assertNotEqual(report, self.store.active()[0])
        self.assertEqual(len(preview.active()), 1)
        self.now += timedelta(hours=1)
        later = preview.register(ReportRequest(**EDGE), "client")
        self.now = START + timedelta(hours=2)
        self.assertEqual(self.store.active(), [])
        self.assertEqual(preview.active(), [later])
        preview.resolve(ResolveReportRequest(**NODE), "client")
        self.assertEqual(self.store.recent()[0].status, "advisory")

    def test_concurrent_instances_agree(self):
        stores = [self.new(PROD), self.new(PROD)]
        with ThreadPoolExecutor(max_workers=2) as pool:
            first, second = pool.map(lambda s: s.register(ReportRequest(**NODE), "client"), stores)
        self.assertEqual(first, second)
        self.assertEqual(stores[0].active(), [first])
