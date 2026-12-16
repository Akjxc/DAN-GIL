"""Hard blocks are applied before any route preference or fallback."""

from datetime import datetime, timedelta, timezone
from typing import Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import networkx as nx
from pydantic import AwareDatetime, BaseModel, ConfigDict

from backend.graph import validate_schedule

try:
    SEOUL = ZoneInfo("Asia/Seoul")
except ZoneInfoNotFoundError:
    # Windows installations without the IANA database. Modern Korea uses UTC+9.
    SEOUL = timezone(timedelta(hours=9), "Asia/Seoul")


def seoul_time(departure_at=None):
    if departure_at is None:
        return datetime.now(SEOUL)
    if isinstance(departure_at, str):
        departure_at = datetime.fromisoformat(departure_at)
    if not isinstance(departure_at, datetime) or departure_at.utcoffset() is None:
        raise ValueError("departure_at requires a timezone")
    try:
        return departure_at.astimezone(SEOUL)
    except OverflowError as exc:
        raise ValueError("departure_at outside supported range") from exc


def schedule_status(edge, local):
    validate_schedule(edge)
    start, end = edge.get("open_time"), edge.get("close_time")
    weekday = local.weekday()
    if start is not None:
        clock = local.strftime("%H:%M")
        if start > end:
            if clock < end:
                weekday = (weekday - 1) % 7
            elif clock < start:
                return "closed"
        elif not start <= clock < end:
            return "closed"
    if weekday >= 5 and edge.get("is_weekend_open") is False:
        return "weekend_closed"
    if start is None or (weekday >= 5 and edge.get("is_weekend_open") is None):
        return "unknown"
    return "open"


class Restriction(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)
    target_type: Literal["edge", "node"]
    target_id: str
    reason: str
    expires_at: AwareDatetime | None = None


def known_edge_ids(graph, ids):
    return not ids or set(ids) <= {edge["id"] for _, _, edge in graph.edges(data=True)}


def active_restrictions(graph, excluded_edge_ids, restrictions, local):
    if not known_edge_ids(graph, excluded_edge_ids):
        raise ValueError("Unknown excluded edge ID")
    reasons = [Restriction.model_validate(item) for item in restrictions]
    reasons = [r for r in reasons if r.expires_at is None or r.expires_at > local]
    reasons.extend(
        Restriction(target_type="edge", target_id=edge_id, reason="사용자 제외")
        for edge_id in dict.fromkeys(excluded_edge_ids)
    )
    for _, _, edge in graph.edges(data=True):
        status = schedule_status(edge, local)
        if status in ("closed", "weekend_closed"):
            reasons.append(Restriction(target_type="edge", target_id=edge["id"],
                                       reason="주말 휴무" if status == "weekend_closed" else "운영시간 외"))
    return reasons


def blocked_view(graph, reasons):
    nodes = {r.target_id for r in reasons if r.target_type == "node"}
    edges = {r.target_id for r in reasons if r.target_type == "edge"}
    return nx.subgraph_view(
        graph,
        filter_node=lambda node: node not in nodes,
        filter_edge=lambda u, v: graph.edges[u, v]["id"] not in edges,
    )


def restricted_graph(graph, excluded_edge_ids, restrictions=(), departure_at=None):
    """Return a read-only request view and all active restrictions."""
    reasons = active_restrictions(graph, excluded_edge_ids, restrictions, seoul_time(departure_at))
    return blocked_view(graph, reasons), [r.model_dump(mode="json") for r in reasons]


def affected_reasons(graph, restrictions, solve, *, no_route=False):
    """On failure also explain blocks on successive fallback paths."""
    affected = []
    view = graph
    while restrictions:
        try:
            path, _, _ = solve(view)
        except (nx.NetworkXNoPath, nx.NodeNotFound):
            break
        targets = {("node", node) for node in path}
        targets.update(("edge", graph.edges[u, v]["id"]) for u, v in zip(path, path[1:]))
        hits = [r for r in restrictions if (r.target_type, r.target_id) in targets]
        affected.extend(hits)
        if not no_route or not hits:
            break
        view = blocked_view(graph, affected)
    return [r.model_dump(mode="json") for r in affected]
