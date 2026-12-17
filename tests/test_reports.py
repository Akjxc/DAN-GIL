"""Offline tests, including two spawned ASGI servers on loopback."""

import multiprocessing
import os
import socket
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import httpx
import uvicorn
from fastapi.testclient import TestClient

from backend.agent import RouteAgent
from backend.main import app
from backend.reports import LIMIT, UNVERIFIED, MemoryStore, SQLiteStore, StoreUnavailable, get_store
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


class ReportTests(unittest.TestCase):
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

    def test_server_clock_dedup_and_independent_expiry(self):
        first = self.post()
        self.assertEqual(first["reported_at"], "2026-12-17T03:00:00Z")
        self.assertEqual(first["expires_at"], "2026-12-17T05:00:00Z")
        self.now += timedelta(minutes=119)
        self.assertEqual(self.post(), first)
        second = self.post(dict(NODE, reason="공사"))
        self.assertEqual(self.client.get("/api/blocks").json(), [first, second])
        self.now += timedelta(minutes=1)
        self.assertEqual(self.client.get("/api/blocks").json(), [second])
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
            self.assertEqual(client.get("/api/blocks").json(), [])
            self.assertEqual(client.post("/api/routes", json=ROUTE).json(), original)
