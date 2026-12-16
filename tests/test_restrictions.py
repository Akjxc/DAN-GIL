import unittest
from unittest.mock import patch

import networkx as nx
from fastapi.testclient import TestClient

from backend.main import app, routes
from backend.tools import FindRouteArgs, ToolExecutor


class RestrictionTests(unittest.TestCase):
    def setUp(self):
        self.graph = nx.Graph()
        for node in "abc":
            self.graph.add_node(node, id=node, name=node, kind="entrance")
        for u, v, condition in [("a", "b", "flat"), ("b", "c", "stair"), ("a", "c", "flat")]:
            self.graph.add_edge(u, v, id=u + v, kind="indoorPath", condition=condition,
                                distance_m=1, **{"from": u, "to": v})
        for target in ("backend.main.load_graph", "backend.routing.load_graph"):
            loader = patch(target, return_value=self.graph)
            loader.start()
            self.addCleanup(loader.stop)
        self.args = dict(start_node_id="c", end_node_id="a", excluded_edge_ids=["ac"])

    def test_bidirectional_detour_and_reversed_edges_all_metrics(self):
        original = self.graph.copy()
        for metric in ("cost", "distance", "indoor_priority"):
            for start, end in (("a", "c"), ("c", "a")):
                with self.subTest(metric=metric, start=start):
                    args = FindRouteArgs(start_node_id=start, end_node_id=end, metric=metric,
                                         excluded_edge_ids=["ac"])
                    direct = routes(args)
                    executor = ToolExecutor()
                    executor.known_node_ids.update(self.graph)
                    chat = executor.execute("find_route", args.model_dump())
                    self.assertEqual(direct["bypassed_reasons"], chat["bypassed_reasons"])
                    self.assertEqual(direct["bypassed_reasons"], [
                        dict(target_type="edge", target_id="ac", reason="사용자 제외", expires_at=None)
                    ])
                    for result in (direct, chat):
                        ids = ["ab", "bc"] if start == "a" else ["bc", "ab"]
                        self.assertEqual([e["id"] for e in result["edges"]], ids)
                        self.assertEqual([(e["from"], e["to"]) for e in result["edges"]],
                                         [(start, "b"), ("b", end)])
                    fresh = routes(args.model_copy(update={"excluded_edge_ids": []}))
                    self.assertEqual([edge["id"] for edge in fresh["edges"]], ["ac"])
                    self.assertEqual(fresh["bypassed_reasons"], [])
        self.assertTrue(nx.utils.graphs_equal(original, self.graph))

    def test_unknown_edge_rejected_even_alongside_known_id(self):
        response = TestClient(app).post("/api/routes", json={
            **self.args, "excluded_edge_ids": ["ac", "unknown"], "metric": "distance",
        })
        self.assertEqual(response.status_code, 400)
        with patch("backend.main.run_chat") as run_chat:
            response = TestClient(app).post("/api/chat", json={
                "message": "길찾기", "excluded_edge_ids": ["unknown"],
            })
            self.assertEqual(response.status_code, 400)
            run_chat.assert_not_called()

    def test_blocked_endpoints_including_same_node(self):
        for node in "ac":
            reason = dict(target_type="node", target_id=node, reason="폐쇄", expires_at=None)
            self.graph.graph["restrictions"] = [reason]
            for metric in ("cost", "distance", "indoor_priority"):
                for start, end in (("a", "c"), (node, node)):
                    args = FindRouteArgs(start_node_id=start, end_node_id=end, metric=metric)
                    result = routes(args)
                    self.assertEqual(result["status"], "no_route")
                    self.assertIn("통제", result["message"])
                    self.assertEqual(result["bypassed_reasons"], [reason])
                    self.assertEqual((result["nodes"], result["edges"]), ([], []))

    def test_opt_in_only_relaxes_soft_exclusions(self):
        args = FindRouteArgs(**self.args, exclude_conditions=["stair"])
        self.assertEqual(routes(args)["status"], "no_route")
        opted_in = args.model_copy(update={"allow_exceptions": True})
        result = routes(opted_in)
        self.assertEqual([e["id"] for e in result["edges"]], ["bc", "ab"])
        self.assertTrue(result["edges"][0]["is_exception"])
        self.graph.graph["restrictions"] = [dict(target_type="edge", target_id="bc", reason="폐쇄")]
        self.assertEqual(routes(opted_in)["status"], "no_route")

    def test_tool_retries_keep_hard_blocks(self):
        executor = ToolExecutor()
        executor.known_node_ids.update(self.graph)
        for ids in (["ac", "ab"], []):
            result = executor.execute("find_route", {**self.args, "excluded_edge_ids": ids})
            self.assertEqual(result["status"], "no_route")
            self.assertEqual([r["target_id"] for r in result["bypassed_reasons"]], ["ac", "ab"])
