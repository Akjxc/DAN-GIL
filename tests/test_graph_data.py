import json
import tempfile
import unittest
from pathlib import Path

from backend.graph import edge_geometry, load_graph


def point(lat, lon):
    return {"latitude": lat, "longitude": lon}


A = point(-90, -180)
B = point(90, 180)
NODES = [{"id": "a", "floor": -1, **A}, {"id": "b", "floor": 2, **B}]
EDGE = {"id": "ab", "from": "a", "to": "b"}


def load_documents(*documents):
    with tempfile.TemporaryDirectory() as directory:
        for i, document in enumerate(documents):
            Path(directory, f"{i}.json").write_text(json.dumps(document), encoding="utf-8")
        return load_graph(directory)


class GraphDataTests(unittest.TestCase):
    def test_cross_file_references_empty_document_and_missing_measurements(self):
        graph = load_documents({"edges": [EDGE]}, {}, {"nodes": NODES})
        self.assertEqual(graph.edges["b", "a"], EDGE)
        self.assertEqual(edge_geometry(graph, "b", "a"), [])

    def test_duplicate_ids_across_files(self):
        first = {"nodes": [*NODES, {"id": "c"}], "edges": [EDGE]}
        with self.assertRaisesRegex(ValueError, "Duplicate node ID: a"):
            load_documents(first, {"nodes": [{"id": "a"}]})
        with self.assertRaisesRegex(ValueError, "Duplicate edge ID: ab"):
            load_documents(first, {"edges": [dict(EDGE, to="c")]})
        with self.assertRaisesRegex(ValueError, "undirected connection"):
            load_documents(first, {"edges": [{"id": "ba", "from": "b", "to": "a"}]})

    def test_endpoints_must_be_declared(self):
        for field in ("from", "to"):
            for value in ("unknown", "", None):
                with self.subTest(field=field, value=value), self.assertRaisesRegex(ValueError, "ab"):
                    load_documents({"nodes": NODES, "edges": [{**EDGE, field: value}]})

    def test_invalid_nodes(self):
        for fields in ({"latitude": 0}, {"longitude": 0}, point(None, None),
                       point(91, 0), point(0, -181), point(False, 1), point("1", 2),
                       point(float("nan"), 1), point(0, float("inf")),
                       {"floor": True}, {"floor": 1.5}, {"floor": "2"}):
            with self.subTest(fields=fields), self.assertRaisesRegex(ValueError, "bad"):
                load_documents({"nodes": [{"id": "bad", **fields}]})

    def test_measurement_units(self):
        for field in ("distance_m", "duration_seconds", "stairs_count"):
            for value in (-1, True, "1", float("inf"), float("nan")):
                with self.subTest(field=field, value=value), self.assertRaisesRegex(ValueError, field):
                    load_documents({"nodes": NODES, "edges": [{**EDGE, field: value}]})
        with self.assertRaisesRegex(ValueError, "stairs_count"):
            load_documents({"nodes": NODES, "edges": [dict(EDGE, stairs_count=1.5)]})
        for value in (None, 0, 1):
            edge = dict(EDGE, distance_m=value, duration_seconds=0.5, stairs_count=value)
            graph = load_documents({"nodes": NODES, "edges": [edge]})
            self.assertEqual(graph.edges["a", "b"], edge)

    def test_geometry_follows_traversal_without_reordering_storage(self):
        points = [A, point(0, 1), point(1, 0), B]
        graph = load_documents({"nodes": NODES, "edges": [dict(EDGE, geometry=points)]})
        self.assertEqual(edge_geometry(graph, "b", "a"), points[::-1])
        self.assertEqual(edge_geometry(graph, "a", "b"), points)

    def test_geometry_requires_valid_points_in_source_order(self):
        for points in (None, [], [A], [B, A], [A, A], [A, point(0, 181), B], [A, [0, 1], B]):
            with self.subTest(points=points), self.assertRaisesRegex(ValueError, "ab"):
                load_documents({"nodes": NODES, "edges": [dict(EDGE, geometry=points)]})

    def test_shared_elevator_has_one_landing_per_floor(self):
        nodes = [*NODES, {"id": "lift", "kind": "elevator"}, {"id": "c", "floor": -1}]
        lower, upper = point(0, 1), point(0, 2)
        edges = [
            {"id": "al", "from": "a", "to": "lift", "geometry": [A, lower]},
            {"id": "lb", "from": "lift", "to": "b", "geometry": [upper, B]},
            {"id": "lc", "from": "lift", "to": "c", "geometry": [lower, A]},
        ]
        graph = load_documents({"nodes": nodes, "edges": edges})
        self.assertEqual(edge_geometry(graph, "b", "lift"), [B, upper])
        self.assertEqual(edge_geometry(graph, "lift", "a"), [lower, A])
        self.assertNotIn("latitude", graph.nodes["lift"])
        edges[-1]["geometry"] = [dict(lower, floor=2), A]
        with self.assertRaisesRegex(ValueError, "floor mismatch on lc"):
            load_documents({"nodes": nodes, "edges": edges})
        edges[-1]["geometry"] = [upper, A]
        with self.assertRaisesRegex(ValueError, "lift, floor -1"):
            load_documents({"nodes": nodes, "edges": edges})
