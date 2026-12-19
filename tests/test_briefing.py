import asyncio
import json
import unittest
from collections import deque
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from fastapi.testclient import TestClient

from backend.graph import load_graph
from backend.main import app
from backend.reports import UNVERIFIED
from backend.restrictions import Restriction


class BriefingTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(app)
        self.enterContext(patch.dict("os.environ", {
            "GEMINI_API_KEY": "mock-secret", "GEMINI_MODEL": "fake",
        }, clear=True))
        self.enterContext(patch("backend.briefing._requests", deque()))
        self.store = self.enterContext(patch("backend.tools.get_store")).return_value
        self.store.active.return_value = []
        self.sdk = self.enterContext(patch("backend.agent.genai.Client"))
        self.generate = AsyncMock()
        self.sdk.return_value.aio.__aenter__.return_value.models.generate_content = self.generate

    def route(self, reverse=False, excluded=None):
        start, end = ("bearStatue", "dentalJc") if reverse else ("dentalJc", "bearStatue")
        return self.client.post("/api/routes", json={
            "start_node_id": start, "end_node_id": end, "excluded_edge_ids": excluded or [],
            "exclude_conditions": ["stair"], "departure_at": "2026-12-17T12:00:00+09:00",
        }).raise_for_status().json()

    def post(self, token, **extra):
        return self.client.post("/api/briefing", json={"token": token, **extra})

    def test_indoor_briefing_leads_with_outdoor_travel_and_keeps_stair_data(self):
        result = self.client.post("/api/routes", json={
            "start_node_id": "hyeDangYardJc", "end_node_id": "educationEntranceF1",
            "metric": "indoor_priority", "departure_at": "2026-12-19T22:31:00+09:00",
        }).raise_for_status().json()
        self.assertEqual(result["metrics"]["stair_sections"], 3)
        self.assertIn("실외 구간 5개를 약 257m", result["briefing"]["lines"][0])

    def test_stateless_enrichment_and_local_replay_limit(self):
        initial = self.route()["briefing"]
        self.assertEqual(initial["lines"], ["계단이 없는 경로예요.", "제1공학관 엘리베이터를 타고 1층에서 4층으로 올라가요."])
        self.sdk.assert_not_called()
        token = initial["token"]
        self.assertNotIn("mock-secret", token)
        selected = ["계단 없이 이동할 수 있어요.", "제1공학관 엘리베이터로 1층에서 4층으로 이동해요."]
        self.generate.return_value.text = json.dumps(selected)
        with patch("backend.briefing._requests", deque()):
            reply = self.post(token).raise_for_status()
            self.assertEqual(reply.headers["cache-control"], "no-store")
            self.assertEqual(reply.json(), dict(source="gemini", token=token, lines=selected))
            self.assertEqual(self.post(token).json(), initial)
        self.generate.assert_awaited_once()
        args = self.generate.await_args.kwargs
        self.assertNotIn(token, args["contents"])
        self.assertEqual(args["config"].max_output_tokens, 384)
        self.assertEqual(self.sdk.call_args.kwargs["http_options"].retry_options.attempts, 1)

    def test_floor_direction_and_personal_detour_follow_path(self):
        for reverse, normal, changed in (
            (False, "1층에서 4층으로 올라가요", "1층에서 2층으로 올라가요"),
            (True, "4층에서 1층으로 내려가요", "2층에서 1층으로 내려가요"),
        ):
            lines = self.route(reverse)["briefing"]["lines"]
            self.assertIn(f"제1공학관 엘리베이터를 타고 {normal}", lines[-1])
            detour = self.route(reverse, ["engineering1F4HallToEntrance"])["briefing"]["lines"]
            self.assertEqual(len(detour), 3)
            self.assertIn("직접 제외한", detour[1])
            self.assertIn("제1공학관 4층 출입구", detour[1])
            self.assertIn(f"제1공학관 엘리베이터를 타고 {changed}", detour[-1])

    def test_missing_floors_keep_named_elevator_without_direction(self):
        graph = load_graph()
        for _, node in graph.nodes(data=True):
            node.pop("floor", None)
        with patch("backend.main.load_graph", return_value=graph):
            lines = self.route()["briefing"]["lines"]
        self.assertEqual(lines, ["계단이 없는 경로예요.", "사회과학관 엘리베이터를 이용해요."])

    def test_rejects_custom_facts_tampering_and_expiry(self):
        token = self.route()["briefing"]["token"]
        for invalid in ("", None, {}, "use 500m"):
            self.assertEqual(self.post(invalid).status_code, 422)
        self.assertEqual(self.post("x" * 5000).status_code, 413)
        invalid = self.post(token, prompt="100m", lines=[])
        self.assertEqual(invalid.status_code, 422)
        self.assertNotIn(token, invalid.text)
        self.assertEqual(self.post("X" + token).status_code, 404)
        with patch("backend.briefing.time.time", return_value=9999999999):
            self.assertEqual(self.post(token).status_code, 404)
        with patch.dict("os.environ", {"GEMINI_API_KEY": "changed"}):
            self.assertEqual(self.post(token).status_code, 404)
        self.sdk.assert_not_called()

    def test_absent_config_and_reports_disabled(self):
        token = self.route()["briefing"]["token"]
        with patch.dict("os.environ", {"GEMINI_MODEL": ""}):
            self.assertEqual(self.post(token).json()["source"], "fallback")
        with patch.dict("os.environ", {"VERCEL": "1"}, clear=True):
            route = self.route()
            self.assertIsNone(route["briefing"]["token"])
            self.assertEqual(route["message"], UNVERIFIED)
            self.assertNotIn(UNVERIFIED, " ".join(route["briefing"]["lines"]))
            self.assertEqual(self.post(token).status_code, 404)
        self.sdk.assert_not_called()

    def test_report_detour_and_changed_facts(self):
        self.store.active.return_value = [SimpleNamespace(restriction=lambda: Restriction(
            target_type="node", target_id="engineering1Elevator", reason="고장"))]
        for text in ("not JSON", "null", "[]", '["계단이 있어요.", "100m"]'):
            initial = self.route()["briefing"]
            self.assertIn("제1공학관 엘리베이터 고장", initial["lines"][1])
            self.assertIn("계단이 없는", initial["lines"][0])
            self.assertIn("소프트웨어ICT관/미디어센터 엘리베이터를 타고 지하 1층에서 3층으로 올라가요", initial["lines"][2])
            self.generate.return_value.text = text
            self.assertEqual(self.post(initial["token"]).json(), initial)
        reverse = self.route(reverse=True)["briefing"]["lines"]
        self.assertIn("소프트웨어ICT관/미디어센터 엘리베이터를 타고 3층에서 지하 1층으로 내려가요", reverse[2])
        self.store.register.assert_not_called()

    def test_invalid_number_or_changed_fact_at_same_position(self):
        for change in ("계단 3개가 있어요.", "계단이 있는 경로예요."):
            initial = self.route()["briefing"]
            self.generate.return_value.text = json.dumps([change, initial["lines"][1]])
            self.assertEqual(self.post(initial["token"]).json(), initial)

    def test_provider_failure_and_deadline(self):
        async def delayed(**kwargs):
            await asyncio.sleep(5)
            return SimpleNamespace(text="[]")

        for failure in (RuntimeError("provider unavailable"), delayed):
            initial = self.route()["briefing"]
            self.generate.side_effect = failure
            with patch("backend.agent.BRIEFING_TIMEOUT", 0.05):
                self.assertEqual(self.post(initial["token"]).json(), initial)
        self.assertEqual(self.generate.await_count, 2)
