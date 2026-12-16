import unittest
from datetime import datetime
from unittest.mock import patch

import networkx as nx
from fastapi.testclient import TestClient

from backend.agent import ChatRequest
from backend.graph import load_graph, validate_schedule
from backend.main import app, routes
from backend.restrictions import SEOUL, schedule_status, seoul_time
from backend.tools import FindRouteArgs, ToolExecutor, call_routing


HOURS = dict(open_time="06:00", close_time="22:00", is_weekend_open=False)
ARGS = dict(start_node_id="a", end_node_id="c")


class ScheduleTests(unittest.TestCase):
    def setUp(self):
        self.graph = nx.Graph()
        for node in "abcxy":
            self.graph.add_node(node, id=node, name=node, kind="entrance")
        for u, v in ("ac", "ab", "bc", "xy"):
            self.graph.add_edge(u, v, id=u + v, kind="indoorPath", condition="flat", distance_m=1)
        self.graph.edges["a", "c"].update(HOURS)
        self.graph.edges["x", "y"].update(HOURS)
        self.graph.graph["restrictions"] = [
            dict(target_type="node", target_id="x", reason="무관"),
            dict(target_type="edge", target_id="ab", reason="만료", expires_at="2026-12-18T05:59+09:00"),
        ]

    def route(self, at, **options):
        args = FindRouteArgs(**ARGS, departure_at=at, **options)
        return call_routing("find_route", args.model_dump(), graph=self.graph)

    def test_boundaries_all_metrics_and_unknown_detour(self):
        for metric in ("cost", "distance", "indoor_priority"):
            for clock, opened in (("05:59", False), ("06:00", True), ("21:59", True), ("22:00", False)):
                with self.subTest(metric=metric, clock=clock):
                    result = self.route(f"2026-12-18T{clock}+09:00", metric=metric)
                    self.assertEqual([e["id"] for e in result["edges"]], ["ac"] if opened else ["ab", "bc"])
                    self.assertEqual({e["schedule_status"] for e in result["edges"]},
                                     {"open"} if opened else {"unknown"})
                    self.assertEqual(result["bypassed_reasons"], [] if opened else [
                        dict(target_type="edge", target_id="ac", reason="운영시간 외", expires_at=None)])

    def test_weekend_and_utc(self):
        at = "2026-12-18T21:00:00Z"  # Saturday 06:00 in Seoul
        self.assertEqual(self.route(at)["bypassed_reasons"][0]["reason"], "주말 휴무")
        self.graph.edges["a", "c"]["is_weekend_open"] = True
        self.assertEqual(self.route(at)["edges"][0]["schedule_status"], "open")
        self.graph.edges["a", "c"]["is_weekend_open"] = None
        self.assertEqual(self.route(at)["edges"][0]["schedule_status"], "unknown")

    def test_overnight_uses_opening_day(self):
        edge = dict(id="night", open_time="22:00", close_time="06:00", is_weekend_open=False)
        for stamp, status in (("18T22:00", "open"), ("19T00:00", "open"), ("19T05:59", "open"),
                              ("19T06:00", "closed"), ("19T22:00", "weekend_closed"),
                              ("21T00:00", "weekend_closed"), ("21T22:00", "open")):
            self.assertEqual(schedule_status(edge, datetime.fromisoformat(f"2026-12-{stamp}+09:00")), status)

    def test_invalid_attributes(self):
        for change in (dict(open_time="24:00"), dict(close_time="11:60"), dict(open_time="6:00"),
                       dict(open_time=None), dict(close_time="06:00"), dict(is_weekend_open=1),
                       dict(is_weekend_open="false")):
            with self.subTest(change=change), self.assertRaises(ValueError):
                validate_schedule({"id": "test", **HOURS, **change})

    def test_affected_only_and_no_route_with_fallback(self):
        at = "2026-12-18T22:00+09:00"
        self.graph.edges["a", "c"]["condition"] = "stair"
        self.assertEqual(self.route(at, exclude_conditions=["stair"])["bypassed_reasons"], [])
        self.graph.graph["restrictions"].append(dict(target_type="node", target_id="b", reason="통제"))
        result = self.route(at, exclude_conditions=["stair"], allow_exceptions=True, excluded_edge_ids=["xy"])
        self.assertEqual(result["status"], "no_route")
        self.assertEqual([r["target_id"] for r in result["bypassed_reasons"]], ["b", "ac"])

    def test_timezone_required_on_both_apis(self):
        client = TestClient(app)
        for endpoint, payload in (("/api/routes", ARGS), ("/api/chat", {"message": "길찾기"})):
            for invalid in ("2026-12-18T06:00", 1797598800):
                response = client.post(endpoint, json={**payload, "departure_at": invalid})
                self.assertEqual(response.status_code, 422)
        self.assertEqual(seoul_time().tzinfo, SEOUL)

    def test_chat_request_overrides_model_time(self):
        from tests.test_agent import calls_response, setup_agent, text_response

        agent, _, _, _ = setup_agent([
            calls_response(("search_places", {"query": "a"}), ("search_places", {"query": "c"})),
            calls_response(("find_route", {**ARGS, "departure_at": "2026-12-18T12:00+09:00"})),
            text_response("안내"),
        ])
        request = ChatRequest(message="길찾기", departure_at="2026-12-18T22:00+09:00")
        with patch("backend.routing.load_graph", return_value=self.graph):
            reply = agent.chat(request, ToolExecutor())
        self.assertEqual(reply.status, "route")
        self.assertEqual([e.id for e in reply.route.edges], ["ab", "bc"])
        self.assertEqual(reply.bypassed_reasons[0].target_id, "ac")

    def test_engineering_fourth_floor_closure(self):
        graph = load_graph()
        graph.edges["engineering1F4Hall", "engineering1EntranceF4"].update(HOURS)
        with patch("backend.main.load_graph", return_value=graph):
            for clock, floor in (("21:59", 4), ("22:00", 2)):
                result = routes(FindRouteArgs(start_node_id="engineering1F4Hall", end_node_id="bearStatue",
                                             departure_at=f"2026-12-18T{clock}+09:00"))
                exits = [n["id"] for n in result["nodes"] if n["id"].startswith("engineering1Entrance")]
                self.assertEqual(exits, [f"engineering1EntranceF{floor}"])
