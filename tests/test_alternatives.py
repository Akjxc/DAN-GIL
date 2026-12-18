"""Offline comparison contract, including the chat-to-routes handoff."""
import unittest
from unittest.mock import patch

import networkx as nx
from fastapi.testclient import TestClient

from backend.main import app
from backend.reports import MemoryStore, ReportRequest
from backend.tools import call_routing
from tests.test_agent import calls_response, setup_agent


class AlternativesTests(unittest.TestCase):
    def setUp(self):
        self.graph = nx.Graph()
        for i, node in enumerate(("start", "end", "a", "b", "c")):
            self.graph.add_node(node, id=node, name=node, kind="entrance",
                                latitude=37, longitude=127 + i / 10000)
        self.edge("start", "a", "stair")
        self.edge("a", "end")
        self.args = dict(start_node_id="start", end_node_id="end", exclude_conditions=["stair"])
        self.enterContext(patch("backend.main.load_graph", return_value=self.graph))
        self.store = MemoryStore()
        self.addCleanup(self.store.db.close)
        self.enterContext(patch("backend.tools.get_store", return_value=self.store))
        self.enterContext(patch("backend.tools.reports_disabled", return_value=False))
        self.client = self.enterContext(TestClient(app))

    def edge(self, u, v, condition="flat", kind="indoorPath", **data):
        self.graph.add_edge(u, v, id=u + v, kind=kind, condition=condition, **data)

    def post(self, **overrides):
        reply = self.client.post("/api/routes", json={**self.args, **overrides})
        self.assertEqual(reply.status_code, 200, reply.text)
        return reply.json()

    def compare(self, **overrides):
        result = self.post(compare_alternatives=True, **overrides)
        self.assertEqual((result["status"], result["nodes"], result["edges"]), ("no_route", [], []))
        self.assertFalse(result.get("alternative_request"))
        return result["alternatives"]

    def test_strict_only_and_explicit_opt_in(self):
        with patch("backend.routing.find_alternatives") as search:
            retry = self.post()["alternative_request"]
            self.assertFalse(retry["allow_exceptions"])
            self.assertFalse(self.post(exclude_kinds=["indoorPath"], exclude_conditions=[]).get("alternative_request"))
            self.edge("start", "end")
            self.assertEqual(self.post(compare_alternatives=True, **retry)["status"], "ok")
            search.assert_not_called()
        for flag in ("true", 1):
            self.assertEqual(self.client.post("/api/routes", json={
                **self.args, "compare_alternatives": flag}).status_code, 422)

    def test_two_candidates_and_partial_data(self):
        self.edge("start", "b", "stair", stairs_count=2)
        self.edge("b", "end", "slope", "outdoorPath", slope_level="gentle")
        first, second = self.compare()
        self.assertEqual([first["kind"], second["kind"]], ["min_stairs", "outdoor_gentle"])
        self.assertEqual(first["label"], "최소 계단 구간")
        self.assertIsNone(first["route"]["metrics"]["stairs_count"])
        for item in first, second:
            self.assertTrue(item["includes_stairs"])
            self.assertTrue(item["route"]["edges"][0]["is_exception"])
            self.assertTrue(item["route"]["briefing"]["lines"])
        self.graph["start"]["a"]["stairs_count"] = 12
        only, = self.compare()
        self.assertEqual(only["route"]["metrics"]["stairs_count"], 2)
        self.assertEqual(only["label"], "최소 계단 단수")
        self.assertEqual(len(self.compare(exclude_conditions=["stair", "slope"])), 1)

    def test_no_unverified_gentle_claim(self):
        self.edge("start", "b", "stair")
        for level in (None, 1, "steep"):
            self.edge("b", "end", "slope", "outdoorPath", slope_level=level)
            self.assertEqual([a["kind"] for a in self.compare()], ["min_stairs"])

    def test_ramp_with_overlapping_shortest_approaches(self):
        self.edge("a", "b")
        self.edge("a", "c")
        self.edge("b", "c", "slope", "outdoorPath", slope_level="gentle")
        self.assertEqual(len(self.compare()), 1)  # A detour back to a is not a route.
        self.edge("c", "end", base_cost=20)
        _, ramp = self.compare()
        self.assertEqual([n["id"] for n in ramp["route"]["nodes"]], ["start", "a", "b", "c", "end"])

    def test_tie_and_new_report_on_replay(self):
        self.edge("start", "b", "stair")
        self.edge("b", "end")
        retry = self.post()["alternative_request"]
        first, = self.compare(**retry)
        self.assertEqual(first, self.compare(**retry)[0])
        blocked = first["route"]["nodes"][1]["id"]
        self.store.register(ReportRequest(target_type="node", target_id=blocked, reason="고장"), "test")
        replacement, = self.compare(**retry)
        self.assertNotIn(blocked, [node["id"] for node in replacement["route"]["nodes"]])

    def test_comparison_cannot_trigger_general_exceptions(self):
        for invalid in (dict(allow_exceptions=True), dict(exclude_conditions=[])):
            response = self.client.post("/api/routes", json={
                **self.args, **invalid, "compare_alternatives": True})
            self.assertEqual(response.status_code, 422)

    def test_closed_shortcut_personal_exclusion_and_schedule(self):
        self.edge("start", "end", "stair", base_cost=0.01)
        self.graph.graph["restrictions"] = [
            dict(target_type="edge", target_id="startend", reason="폐쇄")]
        only, = self.compare(metric="indoor_priority")
        self.assertEqual(only["route"]["edges"][0]["id"], "starta")
        self.assertEqual(self.compare(excluded_edge_ids=["aend"]), [])
        self.graph["a"]["end"].update(open_time="08:00", close_time="10:00")
        self.assertEqual(self.compare(departure_at="2030-01-01T14:00:00+09:00"), [])
        self.graph.graph["restrictions"].append(dict(target_type="node", target_id="end", reason="고장"))
        self.assertEqual(self.compare(), [])

    def test_chat_preserves_constraints_for_explicit_replay(self):
        agent, executor, _, handler = setup_agent([
            calls_response(("search_places", {"query": "장소"})),
            calls_response(("find_route", {**self.args, "allow_exceptions": True})),
        ])
        handler.side_effect = lambda **args: call_routing("find_route", args, graph=self.graph)
        with patch("backend.main.run_chat", side_effect=lambda req: agent.chat(req, executor)):
            reply = self.client.post("/api/chat", json={
                "message": "계단 없이", "excluded_edge_ids": ["aend"],
                "departure_at": "2030-01-01T14:00:00+09:00",
            }).json()
        self.assertEqual(reply["status"], "no_route")
        self.assertIsNone(reply["route"])
        retry = reply["alternative_request"]
        self.assertEqual(retry["excluded_edge_ids"], ["aend"])
        self.assertTrue(retry["departure_at"])
        self.assertEqual(self.compare(**retry), [])
