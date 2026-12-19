import csv
import unittest
from pathlib import Path

import networkx as nx

from backend.graph import load_graph


class EntranceSurveyTests(unittest.TestCase):
    def test_survey_matches_all_graph_entrances(self):
        graph = load_graph()
        survey = Path(__file__).resolve().parents[1] / "docs" / "entrance-survey.csv"
        with survey.open(encoding="utf-8-sig", newline="") as stream:
            rows = list(csv.DictReader(stream))

        entrances = [key for key, node in graph.nodes(data=True) if node["kind"] == "entrance"]
        self.assertTrue(entrances)
        self.assertCountEqual([row["entranceId"] for row in rows], entrances)
        reachable = nx.node_connected_component(graph, "dentalJc")
        for row in rows:
            key = row["entranceId"]
            with self.subTest(entrance=key):
                node = graph.nodes[key]
                self.assertEqual(row["buildingId"], node["buildingId"])
                self.assertEqual(row["층"], str(node["floor"]))
                self.assertIn(key, reachable)
