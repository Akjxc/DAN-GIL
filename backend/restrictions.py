"""Hard blocks are applied before any route preference or fallback."""

from typing import Literal

import networkx as nx
from pydantic import AwareDatetime, BaseModel, ConfigDict


class Restriction(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)
    target_type: Literal["edge", "node"]
    target_id: str
    reason: str
    expires_at: AwareDatetime | None = None


def known_edge_ids(graph, ids):
    return not ids or set(ids) <= {edge["id"] for _, _, edge in graph.edges(data=True)}


def restricted_graph(graph, excluded_edge_ids, restrictions=()):
    """Return a read-only request view and the restrictions applied to it."""
    if not known_edge_ids(graph, excluded_edge_ids):
        raise ValueError("Unknown excluded edge ID")
    reasons = [Restriction.model_validate(item) for item in restrictions]
    reasons.extend(
        Restriction(target_type="edge", target_id=edge_id, reason="사용자 제외")
        for edge_id in dict.fromkeys(excluded_edge_ids)
    )
    nodes = {r.target_id for r in reasons if r.target_type == "node"}
    edges = {r.target_id for r in reasons if r.target_type == "edge"}
    view = nx.subgraph_view(
        graph,
        filter_node=lambda node: node not in nodes,
        filter_edge=lambda u, v: graph.edges[u, v]["id"] not in edges,
    )
    return view, [r.model_dump(mode="json") for r in reasons]
