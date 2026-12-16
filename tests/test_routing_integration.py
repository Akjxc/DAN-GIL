"""Real JSON + team NetworkX routing + AI adapter; no Gemini API requests."""

import unittest
from unittest.mock import patch

import networkx as nx

from backend.graph import load_graph
from backend.main import RouteRequest, places, routes
from backend.routing import find_route, search_places
from backend.tools import FindRouteArgs, ToolExecutor, call_routing


class RoutingIntegrationTests(unittest.TestCase):
    def test_alias_floor_and_basement(self):
        for query, expected in [("정문", "mainGate"),
                                ("소미관 3층", "softwareMediaF3Hall"),
                                ("소미관 지하 1층", "softwareMediaB1Hall"),
                                ("소미관 1층", "softwareMediaF1Hall")]:
            with self.subTest(query=query):
                self.assertEqual([n["id"] for n in search_places(query)["matches"]], [expected])

    def test_ambiguous_engineering_building_keeps_three_candidates(self):
        matches = search_places("공학관 3층")["matches"]
        self.assertEqual({n["building_id"] for n in matches},
                         {"engineering1", "engineering2", "engineering3"})
        self.assertTrue(all(n["floor"] == 3 and n["kind"] == "hall" for n in matches))

    def test_unknown_place_and_unmapped_classroom(self):
        for query in ["없는건물", "제4공학관", "소미관 301호", "소미관 99층"]:
            with self.subTest(query=query):
                self.assertEqual(search_places(query)["matches"], [])

    def test_real_route_excludes_stairs(self):
        executor = ToolExecutor()
        executor.execute("search_places", {"query": "정문"})
        executor.execute("search_places", {"query": "소미관 3층"})
        result = executor.execute("find_route", {
            "start_node_id": "mainGate", "end_node_id": "softwareEntranceF3",
            "exclude_conditions": ["stair"],
        })
        self.assertEqual(result["status"], "ok")
        self.assertEqual(result["nodes"][0]["id"], "mainGate")
        self.assertEqual(result["nodes"][-1]["id"], "softwareEntranceF3")
        self.assertTrue(all(e["condition"] != "stair" for e in result["edges"]))
        self.assertEqual(len(result["edges"]), len(result["nodes"]) - 1)
        self.assertIsNone(result["distance_m"])
        self.assertEqual(result["metric"], "cost")
        self.assertGreater(result["total_cost"], 0)

    def test_dental_to_bear_avoids_stairs_via_engineering_elevator(self):
        result = routes(RouteRequest(
            start_node_id="dentalJc", end_node_id="bearStatue",
            metric="cost", exclude_conditions=["stair"], allow_exceptions=True,
        ))
        self.assertEqual(result["status"], "ok")
        path = [node["id"] for node in result["nodes"]]
        self.assertEqual((path[0], path[-1]), ("dentalJc", "bearStatue"))
        self.assertIn("engineering1Elevator", path)
        self.assertEqual(len(result["edges"]), len(path) - 1)
        self.assertNotIn("stair", [edge["condition"] for edge in result["edges"]])

    def test_missing_node_and_impossible_exclusions(self):
        arguments = {"start_node_id": "mainGate", "end_node_id": "softwareMediaF3Hall",
                     "exclude_kinds": ["outdoorPath", "indoorPath"], "exclude_conditions": []}
        with patch("backend.routing.find_route_with_minimal_exceptions") as fallback:
            self.assertEqual(call_routing("find_route", arguments), {"status": "no_route"})
            fallback.assert_not_called()
        arguments["end_node_id"] = "missing-node"
        self.assertEqual(call_routing("find_route", arguments), {"status": "invalid_request"})

    def test_team_filter_does_not_mutate_original_graph(self):
        graph = load_graph()
        original = graph.copy()
        find_route(graph, "mainGate", "softwareMediaF3Hall", excluded_conditions=["stair"])
        self.assertTrue(nx.utils.graphs_equal(graph, original))

    def test_map_route_reports_minimal_stair_exception(self):
        request = RouteRequest(start_node_id="bearStatue", end_node_id="libraryF3Hall",
                                exclude_conditions=["stair"], allow_exceptions=True)
        strict = routes(request.model_copy(update={"allow_exceptions": False}))
        self.assertEqual(strict["status"], "no_route")
        fallback = routes(request)
        self.assertEqual(fallback["status"], "ok")
        exceptions = [edge for edge in fallback["edges"] if edge["is_exception"]]
        self.assertEqual([edge["condition"] for edge in exceptions], ["stair"])
        self.assertIn("계단 구간 1개", fallback["exception_notice"])

    def test_same_node_returns_one_node_and_no_edges(self):
        result = call_routing("find_route", {
            "start_node_id": "mainGate", "end_node_id": "mainGate",
            "exclude_kinds": [], "exclude_conditions": [],
        })
        self.assertEqual(len(result["nodes"]), 1)
        self.assertEqual(result["edges"], [])
        self.assertEqual(result.get("total_cost"), 0)

    def test_indoor_priority_prefers_shorter_outdoor_distance_even_with_more_edges(self):
        args = FindRouteArgs(start_node_id="mainGate", end_node_id="libraryEntranceF3")
        current = routes(args.model_copy(update={"exclude_kinds": ["outdoorPath"], "allow_exceptions": True}))
        indoor = routes(args.model_copy(update={"metric": "indoor_priority"}))
        self.assertEqual(indoor["status"], "ok")
        self.assertEqual(indoor["metric"], "indoor_priority")
        self.assertGreater(sum(edge["is_exception"] for edge in indoor["edges"]),
                           sum(edge["is_exception"] for edge in current["edges"]))
        self.assertAlmostEqual(indoor["outdoor_distance_m"], 314.3, delta=0.1)
        self.assertIsNone(indoor["distance_m"])

    @patch("backend.routing.KIND_MULTIPLIERS", {"outdoorPath": 1, "indoorPath": 1})
    @patch("backend.routing.CONDITION_COSTS", {"flat": 1, "slope": 2, "stair": 3})
    def test_route_score_uses_distance_and_condition_without_claiming_total_meters(self):
        # At the equator 0.001 longitude degrees is about 111.19493 m.
        # A slope costs twice as much; indoor costs do not depend on coordinates.
        for kind, condition, longitude, base_cost, expected in [
            ("outdoorPath", "flat", 0.001, None, 11.11949),
            ("outdoorPath", "slope", 0.001, None, 22.23899),
            ("outdoorPath", "flat", 0, None, 0),
            ("indoorPath", "flat", 0.001, None, 1),
            ("indoorPath", "stair", 0.001, 4, 12),
        ]:
            with self.subTest(kind=kind, condition=condition, base_cost=base_cost):
                graph = nx.Graph()
                graph.add_node("s", name="Start", latitude=0, longitude=0)
                graph.add_node("t", name="End", latitude=0, longitude=longitude)
                graph.add_edge("s", "t", id="st", **{"from": "s", "to": "t"},
                               kind=kind, condition=condition)
                if base_cost is not None:
                    graph.edges["s", "t"]["base_cost"] = base_cost
                with patch("backend.routing.load_graph", return_value=graph):
                    result = call_routing("find_route", {
                        "start_node_id": "s", "end_node_id": "t",
                        "exclude_kinds": [], "exclude_conditions": [],
                    })
                self.assertEqual(result["metric"], "cost")
                self.assertAlmostEqual(result["total_cost"], expected, places=5)
                self.assertIsNone(result["distance_m"])
                self.assertIsNone(result["duration_seconds"])

    def test_map_route_supports_indoor_endpoints_and_returns_map_coordinates(self):
        indoor_id = "softwareMediaF3Hall"
        self.assertIn(indoor_id, {node["id"] for node in places()})
        result = routes(RouteRequest(start_node_id="mainGate", end_node_id=indoor_id,
                                      exclude_conditions=["stair"]))
        self.assertEqual(result["status"], "ok")
        self.assertEqual(result["cost"], result["total_cost"])
        self.assertIsInstance(result["nodes"][0]["latitude"], float)
        self.assertEqual(result["nodes"][-1]["id"], indoor_id)
        self.assertNotIn("latitude", result["nodes"][-1])
        self.assertTrue(all(edge["condition"] != "stair" for edge in result["edges"]))

    def test_executor_preserves_the_cost_metric_and_score(self):
        executor = ToolExecutor()
        executor.execute("search_places", {"query": "소미관 1층"})
        result = executor.execute("find_route", {
            "start_node_id": "softwareEntranceF1", "end_node_id": "softwareEntranceF1",
        })
        self.assertEqual(result["status"], "ok")
        self.assertEqual(result["metric"], "cost")
        self.assertEqual(result["total_cost"], 0)

    def test_chat_endpoint_candidates_match_map_choices(self):
        executor = ToolExecutor()
        selectable = {node["id"]: node for node in places(endpoints_only=True)}
        for query, node_id in [("곰상", "bearStatue"), ("주차빌딩 앞", "parkingJc"),
                               ("도서관 3층", "libraryEntranceF3")]:
            with self.subTest(query=query):
                self.assertEqual(executor.execute("search_places", {"query": query})["matches"],
                                 [selectable[node_id]])
        for query in ("도서관 3층 복도", "libraryF3Hall", "혜당관 엘리베이터", "소미관 2층"):
            with self.subTest(query=query):
                self.assertEqual(executor.execute("search_places", {"query": query})["matches"], [])
        self.assertEqual(executor.execute("find_route", {
            "start_node_id": "bearStatue", "end_node_id": "libraryF3Hall",
        })["code"], "search_places_first")


if __name__ == "__main__":
    unittest.main()
