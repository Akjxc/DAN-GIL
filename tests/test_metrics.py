import unittest
from unittest.mock import patch

import networkx as nx

from backend.graph import load_graph
from backend.main import routes
from backend.metrics import EdgeMeasurements, route_metrics
from backend.tools import FindRouteArgs, ToolExecutor


class MetricTests(unittest.TestCase):
    def setUp(self):
        self.graph = nx.Graph()
        for index, node in enumerate("abc"):
            self.graph.add_node(node, id=node, name=node, latitude=0, longitude=index / 1000)
        self.graph.add_edge("a", "b", id="ab", kind="indoorPath", condition="stair",
                            distance_m=65, duration_seconds=80, stairs_count=14)
        self.graph.add_edge("b", "c", id="bc", kind="outdoorPath", condition="slope",
                            distance_m=35, duration_seconds=40, slope_level=2)
        self.first = self.graph.edges["a", "b"]
        self.last = self.graph.edges["b", "c"]

    def direct(self, end="c", metric="cost"):
        with patch("backend.main.load_graph", return_value=self.graph):
            return routes(FindRouteArgs(start_node_id="a", end_node_id=end, metric=metric))

    def test_direct_and_chat_tool_preserve_measurements(self):
        expected = dict(distance_m=100, indoor_distance_m=65, indoor_ratio=0.65,
                        duration_seconds=120, stair_sections=1, stairs_count=14)
        for metric in ("cost", "distance", "indoor_priority"):
            with self.subTest(metric=metric), patch("backend.routing.load_graph", return_value=self.graph):
                executor = ToolExecutor()
                executor.known_node_ids.update("ac")
                chat = executor.execute("find_route", dict(start_node_id="a", end_node_id="c", metric=metric))
                for result in (self.direct(metric=metric), chat):
                    self.assertEqual(result["metrics"], expected)
                    self.assertEqual(result["edges"][1]["slope_level"], 2)
                    self.assertEqual(result["distance_m"], 100)
                    self.assertEqual(result["duration_seconds"], 120)

    def test_named_slopes_round_trip_in_direct_and_chat_routes(self):
        for level in ("flat", "gentle", "steep"):
            with self.subTest(level=level), patch("backend.routing.load_graph", return_value=self.graph):
                self.last.update(condition="flat" if level == "flat" else "slope", slope_level=level)
                executor = ToolExecutor()
                executor.known_node_ids.update("ac")
                chat = executor.execute("find_route", dict(start_node_id="a", end_node_id="c"))
                for result in (self.direct(), chat):
                    self.assertEqual(result["edges"][1]["slope_level"], level)

    def test_missing_distance_does_not_use_coordinates_or_cost(self):
        del self.first["distance_m"]
        for metric in ("distance", "cost"):
            result = self.direct(metric=metric)
            metrics = result["metrics"]
            briefing = " ".join(result["briefing"]["lines"])
            self.assertNotRegex(briefing, r"\d+m|%|분")
            self.assertIn("120초", briefing)
            self.assertIsNone(metrics["distance_m"])
            self.assertIsNone(metrics["indoor_distance_m"])
            self.assertIsNone(metrics["indoor_ratio"])
            self.assertEqual(metrics["duration_seconds"], 120)
            if metric == "distance":
                self.assertGreater(result["distance_m"], 0)

    def test_shortest_briefing_leads_with_distance_regardless_of_stairs(self):
        for condition in ("stair", "flat"):
            self.first.update(condition=condition, stairs_count=14 if condition == "stair" else None)
            lines = self.direct(metric="distance")["briefing"]["lines"]
            self.assertIn("100m", lines[0])
            self.assertEqual(" ".join(lines).count("100m"), 1)
            self.assertNotIn("계단", " ".join(lines))
            self.assertIn("120초", " ".join(lines))

    def test_no_stairs_and_missing_duration(self):
        self.first.update(condition="flat", stairs_count=None, duration_seconds=None)
        result = self.direct()
        self.assertIsNone(result["duration_seconds"])
        self.assertIsNone(result["metrics"]["duration_seconds"])
        self.assertEqual(result["metrics"]["stair_sections"], 0)
        self.assertEqual(result["metrics"]["stairs_count"], 0)
        self.assertNotIn("avoided_stairs_count", result["metrics"])

    def test_partial_steps_are_unknown(self):
        self.last.update(condition="stair", slope_level=None)
        metrics = self.direct()["metrics"]
        self.assertEqual(metrics["stair_sections"], 2)
        self.assertIsNone(metrics["stairs_count"])
        self.assertNotRegex(" ".join(self.direct()["briefing"]["lines"]), r"\d+단")

    def test_briefing_uses_recorded_measurements(self):
        lines = self.direct()["briefing"]["lines"]
        self.assertEqual(len(lines), 2)
        self.assertEqual(lines[0], "계단 구간 1개에 총 14단이 있어요.")
        for fact in ("계단 구간 1개", "14단", "100m", "65%", "120초"):
            self.assertIn(fact, " ".join(lines))
        self.assertIn("출발지와 도착지가 같아요.", self.direct("a")["briefing"]["lines"])

    def test_same_endpoint_and_zero_denominator(self):
        self.assertEqual(self.direct("a")["metrics"], dict(
            distance_m=0, indoor_distance_m=0, indoor_ratio=None, duration_seconds=0,
            stair_sections=0, stairs_count=0))
        self.first["distance_m"] = 0
        self.assertIsNone(route_metrics([self.first]).indoor_ratio)

    def test_invalid_optional_fields_rejected_at_graph_load(self):
        EdgeMeasurements.model_validate(dict.fromkeys(EdgeMeasurements.model_fields))
        for field in EdgeMeasurements.model_fields:
            invalid = [-1, True, "2", float("nan"), float("inf")]
            if field in ("stairs_count", "slope_level"):
                invalid.append(1.5)
            if field == "slope_level":
                invalid.append("unknown")
            for value in invalid:
                edge = {"id": "bad", "from": "a", "to": "b", field: value}
                with self.subTest(field=field, value=value), patch(
                    "backend.graph.json.load", return_value={"edges": [edge]}
                ):
                    with self.assertRaisesRegex(ValueError, "bad"):
                        load_graph()
