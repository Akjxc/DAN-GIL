"""Gemini tool declarations and the contract with backend.routing.

No pathfinding is implemented here. ToolExecutor accepts injected handlers for
tests; by default it calls the two functions in the team's routing module.
"""

import importlib
import json
import logging
import math
import re
from collections import Counter
from itertools import islice
from typing import Annotated, Callable, Literal

from pydantic import AwareDatetime, BaseModel, BeforeValidator, ConfigDict, Field, ValidationError, model_validator

from backend.briefing import Briefing
from backend.metrics import EdgeMeasurements, RouteMetrics, route_metrics
from backend.reports import UNVERIFIED, Report, ReportRequest, StoreUnavailable, get_store, reports_disabled
from backend.restrictions import Restriction, active_restrictions, affected_reasons, blocked_view, schedule_status, seoul_time

logger = logging.getLogger(__name__)
Text = Annotated[str, Field(min_length=1, max_length=200, strict=True)]
EdgeKind = Literal["indoorPath", "outdoorPath"]
Condition = Literal["flat", "slope", "stair", "elevator"]


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class SearchPlacesArgs(StrictModel):
    query: Text


DepartureAt = Annotated[AwareDatetime, BeforeValidator(seoul_time)]


class FindRouteArgs(StrictModel):
    departure_at: DepartureAt | None = None
    start_node_id: Text
    end_node_id: Text
    metric: Literal["cost", "distance", "indoor_priority"] = Field(
        default="cost", description="최단거리는 distance, 실내 우선은 indoor_priority, 일반 길찾기는 cost."
    )
    excluded_edge_ids: list[Text] = Field(default_factory=list)
    exclude_kinds: list[EdgeKind] = Field(default_factory=list, max_length=2)
    exclude_conditions: list[Condition] = Field(default_factory=list, max_length=4)
    allow_exceptions: bool = Field(default=False, strict=True, description="조건을 만족하는 길이 없을 때만 예외 구간을 최소화한 대안을 허용합니다.")

    @property
    def has_distance_conflict(self) -> bool:
        return self.metric == "distance" and bool(
            self.exclude_kinds or self.exclude_conditions or self.allow_exceptions
        )


class Place(StrictModel):
    id: Text
    name: Text
    building_id: str | None = None
    floor: int | None = Field(default=None, strict=True)
    kind: str | None = None


class SearchResult(StrictModel):
    matches: list[Place] = Field(max_length=50)
    alternative_entrances: list[Place] = Field(default_factory=list, max_length=50)


class RouteEdge(EdgeMeasurements, StrictModel):
    schedule_status: Literal["open", "unknown"] = "unknown"
    id: Text
    from_node: Text = Field(alias="from")
    to: Text
    kind: EdgeKind
    condition: Condition
    is_exception: bool = False


class RouteResult(StrictModel):
    excluded_edge_ids: list[Text] = Field(default_factory=list)
    alternative_request: FindRouteArgs | None = None
    briefing: Briefing | None = None
    metrics: RouteMetrics | None = None
    reports_available: bool = False
    status: Literal["ok", "no_route", "invalid_request"]
    exclude_conditions: list[Condition] = Field(default_factory=list)
    exclude_kinds: list[EdgeKind] = Field(default_factory=list)
    nodes: list[Place] = Field(default_factory=list, max_length=1000)
    edges: list[RouteEdge] = Field(default_factory=list, max_length=1000)
    metric: Literal["hops", "distance", "time", "cost", "indoor_priority"] = "hops"
    total_cost: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    distance_m: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    outdoor_distance_m: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    duration_seconds: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    bypassed_reasons: list[Restriction] = Field(default_factory=list)
    message: str | None = None
    exception_notice: str | None = None

    @model_validator(mode="after")
    def check_path(self):
        if self.status != "ok":
            if self.nodes or self.edges or self.exception_notice:
                raise ValueError("An unsuccessful route must have an empty path")
            return self
        if not self.nodes or len(self.edges) != len(self.nodes) - 1:
            raise ValueError("A route must contain one edge per consecutive node pair")
        if bool(self.exception_notice) != any(edge.is_exception for edge in self.edges):
            raise ValueError("The exception notice must match the marked segments")
        for start, end, edge in zip(self.nodes, self.nodes[1:], self.edges):
            if (start.id, end.id) != (edge.from_node, edge.to):
                raise ValueError("Route edges do not match the node sequence")
        return self


class ListRecentReportsArgs(StrictModel):
    pass


class SearchAvoidTargetsArgs(StrictModel):
    query: Text


class ProposeResolveArgs(StrictModel):
    query: Text = Field(description="현재 발화에 있는 장소 표현을 그대로 복사하세요. ID를 생성하지 마세요.")
    reason: Literal["폐쇄", "고장", "공사", "침수"] | None = None


class ResolveCandidate(StrictModel):
    id: Text
    target_type: Literal["node", "edge"]
    target_id: Text
    reason: Literal["폐쇄", "고장", "공사", "침수"]
    label: Text
    status: Literal["active", "advisory"]
    reported_at: AwareDatetime
    expires_at: AwareDatetime
    retained_until: AwareDatetime


RECOVERY = r"괜찮|고쳐|수리|복구|정상|풀렸|풀림|열렸|열림|해제|끝났|끝남|통행가능|이용가능|운행재개|다시되|다시돼"


def avoid_targets(graph, query=None):
    """Share graph labels and target matching across history, avoidance and recovery."""
    from backend.routing import canonicalize_place_text, search_places

    if query is None:
        nodes = graph.nodes
        term = None
    else:
        term = canonicalize_place_text(query.replace("통로", "복도"))
        nodes = ([query] if query in graph else
                 [p["id"] for p in search_places(query.replace("통로", "복도"), graph=graph)["matches"]])
    for node in nodes:
        yield dict(target_type="node", target_id=node, label=graph.nodes[node]["name"],
                   avoid_edge_ids=[data["id"] for data in graph[node].values()])
    counts = Counter(data.get("name") for _, _, data in graph.edges(data=True))
    for u, v, data in graph.edges(data=True):
        name = data.get("name") or ""
        endpoints = f"{graph.nodes[u]['name']} ↔ {graph.nodes[v]['name']}"
        if query is not None and query != data["id"] and u not in nodes and v not in nodes:
            if not term or not any(term in canonicalize_place_text(label)
                                   for label in (name, graph.nodes[u]["name"], graph.nodes[v]["name"])):
                continue
        label = name or endpoints
        if name and counts[name] > 1:
            label = f"{name} ({endpoints})"
        yield dict(target_type="edge", target_id=data["id"], label=label, avoid_edge_ids=[data["id"]])


def list_recent_reports(graph):
    if reports_disabled():
        return {"reports_available": False, "reports": []}
    reports = get_store().recent()
    targets = {(t["target_type"], t["target_id"]): t for t in avoid_targets(graph)}
    items = []
    for report in reports:
        target = targets.get((report.target_type, report.target_id))
        if target is None:
            raise StoreUnavailable
        items.append({**report.model_dump(mode="json"), **target})
    return {"reports_available": True, "reports": items}


def resolve_candidates(message: str, args: ProposeResolveArgs, recent_reports: list[Report],
                       graph=None) -> list[ResolveCandidate]:
    from backend.routing import canonicalize_place_text, load_graph

    text = re.sub(r"\s+", "", message)
    query = re.sub(r"\s+", "", args.query)
    if (re.search(r"[?？]|맞아|인가|일까|나요|는지|니[.!]*$|취소|아니|않|아냐|아직|안고쳐|안풀렸|안열렸|막혔|막혀|고장났"
                  r"|수리중|복구중|수리예정|복구예정|안돼|안되", text)
            or not re.search(RECOVERY, text)):
        return []
    canonical = canonicalize_place_text(query)
    raw = re.search((r"(?<!\d)" if query[:1].isdigit() else "") + re.escape(query), text)
    if not raw and not (canonical and canonical in canonicalize_place_text(text)):
        return []
    if graph is None:
        graph = load_graph()
    labels = {(t["target_type"], t["target_id"]): t["label"] for t in avoid_targets(graph, args.query)}
    candidates = []
    for report in recent_reports:
        label = labels.get((report.target_type, report.target_id))
        if (label and report.resolved_at is None and report.status in ("active", "advisory")
                and (args.reason is None or args.reason == report.reason)):
            candidates.append(ResolveCandidate(**report.model_dump(exclude={"resolved_at"}), label=label))
    return sorted(candidates, key=lambda c: (c.status == "active", c.reported_at), reverse=True)


class ProposeReportArgs(StrictModel):
    query: Text = Field(description="현재 발화에 있는 장소 표현을 그대로 복사하세요. ID를 생성하지 마세요.")
    reason: Literal["폐쇄", "고장", "공사", "침수"]


class ReportCandidate(ReportRequest):
    label: Text
    personal_edge_ids: list[Text]


def report_candidates(message: str, args: ProposeReportArgs, route_edge_ids: list[str]):
    """Only the graph supplies IDs. Route context ranks choices without hiding ambiguity."""
    from backend.routing import canonicalize_place_text, load_graph, search_places

    text = re.sub(r"\s+", "", message)
    query = re.sub(r"\s+", "", args.query)
    canonical_query = canonicalize_place_text(query)
    # Digit-leading queries (1공) must not match inside longer numbers (11공).
    raw_grounded = re.search((r"(?<!\d)" if query[:1].isdigit() else "") + re.escape(query), text) is not None
    if not (raw_grounded or (canonical_query and canonical_query in canonicalize_place_text(text))) or re.search(
        r"[?？]|취소|아니|않|아냐|열렸|풀렸|해제|정상|복구|빼줘|제외|피해|맞아|인가|일까|나요|는지|니[.!]*$", text
    ):
        return []
    evidence = {"폐쇄": r"막혔|막힘|막혀|폐쇄|통제|차단|통행불가|(?:갈|갈수|지나갈수|통행할수|이동할수)없|못(?:가|감|지나가)",
                "고장": r"고장|작동안|멈췄", "침수": r"침수|물에잠", "공사": "공사"}
    if re.search(RECOVERY, text) or not re.search(evidence[args.reason], text):
        return []
    # Remove Korean subject/topic/location particles after grounding the original query.
    query = re.sub(r"(?:으로|에서|까지|에는|은|는|이|가|을|를|에|로)$", "", query)
    query = {"이길로": "이길", "이쪽": "이길", "여기로": "여기"}.get(query, query)
    graph = load_graph()
    route = set(route_edge_ids)
    if query.isascii() and query not in graph:
        return []
    if query in {"이구간", "이길", "여기"}:
        matches = []
        edges = [(u, v) for u, v, data in graph.edges(data=True) if data["id"] in route]
    else:
        matches = search_places(query.replace("통로", "복도"), graph=graph)["matches"]
        if not matches or len({p["building_id"] for p in matches}) > 1:
            return []
        # Place search defaults to entrances for building-only queries.
        if any(p["kind"] == "entrance" for p in matches) and not any(word in query for word in ("입구", "출입구")) and query not in graph:
            return []
        edges = []
    candidates = []
    for place in matches:
        node = place["id"]
        incident = [data["id"] for data in graph[node].values()]
        candidates.append(ReportCandidate(target_type="node", target_id=node, label=place["name"],
                                          reason=args.reason, personal_edge_ids=incident))
        if place["kind"] == "hall" and "통로" in text:
            edges.extend(graph.edges(node))
    for u, v in edges:
        edge_id = graph.edges[u, v]["id"]
        candidates.append(ReportCandidate(
            target_type="edge", target_id=edge_id, reason=args.reason,
            label=f"{graph.nodes[u]['name']} ↔ {graph.nodes[v]['name']}", personal_edge_ids=[edge_id],
        ))
    return sorted(candidates, key=lambda item: route.isdisjoint(item.personal_edge_ids))


ARGUMENT_MODELS = {
    "list_recent_reports": ListRecentReportsArgs,
    "search_avoid_targets": SearchAvoidTargetsArgs,
    "search_places": SearchPlacesArgs,
    "find_route": FindRouteArgs,
}
DESCRIPTIONS = {
    "list_recent_reports": "최근 24시간 제보의 상태와 개인 회피용 구간 ID를 조회합니다.",
    "search_avoid_targets": "장소·시설·통로 이름으로 개인 회피용 구간 ID를 조회합니다.",
    "propose_resolve": "현재 사용자가 복구 사실을 알릴 때만 해제 후보를 조회합니다. 해제하지 않습니다.",
    "propose_report": "현재 사용자가 통행 장애를 알릴 때만 장소와 사유로 제보 후보를 조회합니다. 저장하지 않습니다.",
    "search_places": (
        "지도에서 선택 가능한 출입구와 주요 장소를 이름, 별칭, 층으로 검색합니다. "
        "건물과 층을 입력하면 해당 층의 출입구 후보를 찾습니다. "
        "출발지와 목적지는 이 도구의 결과로 확인하세요. 후보가 여러 개면 "
        "사용자가 구분할 정보를 요청하고 임의로 선택하지 마세요."
    ),
    "find_route": (
        "확인된 두 노드 사이의 양방향 경로를 계산합니다. 노드 ID는 이번 요청의 "
        "search_places 결과에서 선택해야 합니다. exclude_kinds와 "
        "exclude_conditions에 해당하는 엣지는 먼저 제외합니다. "
        "최단거리나 가장 짧은 길을 요청하면 metric=distance를 사용합니다. "
        "실내 위주 요청에는 metric=indoor_priority를 사용합니다. 실외 거리 합을 최소화하며 명시한 제외 조건은 모두 지킵니다. "
        "단순한 실내 우선 요청에서는 실외를 exclude_kinds에 넣지 않고 allow_exceptions는 false로 설정하세요. "
        "거리 기준과 회피 조건을 함께 요청하면 사용자가 어느 쪽을 우선할지 질문하세요. "
        "metric=cost는 실외 거리와 실내 기본 비용에 조건별 가중치를 적용합니다. "
        "계단을 못 쓰면 exclude_conditions에 stair를 넣으세요. "
        "사용자가 예외를 명시적으로 허용한 경우에만 allow_exceptions를 true로 설정하세요. excluded_edge_ids는 항상 차단합니다. "
        "'계단은 못 써', '절대 포함하지 마' 같은 필수 조건이나 휠체어 요청이면 false로 설정하세요. "
        "제외 목록을 지우지 마세요. 대안이 가능하면 서버가 예외 구간을 최소화합니다."
    ),
}
TOOL_DECLARATIONS = [
    {
        "name": name,
        "description": DESCRIPTIONS[name],
        "parameters_json_schema": model.model_json_schema(),
    }
    for name, model in {**ARGUMENT_MODELS, "propose_report": ProposeReportArgs,
                        "propose_resolve": ProposeResolveArgs}.items()
]


class RoutingNotReady(Exception):
    pass


def exception_notice(edges, excluded_kinds, excluded_conditions):
    kind_labels = {"indoorPath": "실내", "outdoorPath": "실외"}
    condition_labels = {"flat": "평지", "slope": "경사", "stair": "계단", "elevator": "엘리베이터"}
    exclusions = [("kind", value, kind_labels[value]) for value in sorted(set(excluded_kinds))]
    exclusions += [("condition", value, condition_labels[value]) for value in sorted(set(excluded_conditions))]
    included = []
    for field, value, label in exclusions:
        count = sum(edge[field] == value for edge in edges)
        if count:
            included.append(f"{label} 구간 {count}개")
    labels = "·".join(label for _, _, label in exclusions)
    total = sum(edge["is_exception"] for edge in edges)
    breakdown = f" ({', '.join(included)})" if len(included) > 1 else ""
    segments = f"예외 구간 {total}개{breakdown}" if len(included) > 1 else included[0]
    return f"{labels} 구간을 모두 제외하면 가능한 경로가 없어서, 대안 경로에 {segments}를 포함했어요."


def call_routing(name: str, arguments: dict, *, graph=None, restrictions=None) -> dict:
    """Adapt the team's NetworkX path list to the AI's structured result."""
    try:
        module = importlib.import_module("backend.routing")
    except ModuleNotFoundError as exc:
        if exc.name == "backend.routing":
            raise RoutingNotReady from exc
        raise
    import networkx as nx

    if graph is None:
        graph = module.load_graph()
    if name == "search_places":
        return module.search_places(arguments["query"], graph=graph, endpoints_only=True)
    if name == "list_recent_reports":
        return list_recent_reports(graph)
    if name == "search_avoid_targets":
        return {"matches": list(islice(avoid_targets(graph, arguments["query"]), 20))}
    if name != "find_route":
        raise ValueError("Unknown routing tool")
    excluded_kinds = arguments["exclude_kinds"]
    excluded_conditions = arguments["exclude_conditions"]
    metric = arguments.get("metric", "cost")
    route_args = {
        "start": arguments["start_node_id"], "end": arguments["end_node_id"],
        "excluded_kinds": excluded_kinds, "excluded_conditions": excluded_conditions,
    }
    if route_args["start"] not in graph or route_args["end"] not in graph:
        return {"status": "invalid_request"}
    try:
        if restrictions is None:
            restrictions = graph.graph.get("restrictions", ())
        local = seoul_time(arguments.get("departure_at"))
        blocks = active_restrictions(graph, arguments.get("excluded_edge_ids", []), restrictions, local)
        # Live reports use server time, independent of requested schedule time.
        reports_available = not reports_disabled()
        if reports_available:
            blocks.extend(report.restriction() for report in get_store().active())
        available = blocked_view(graph, blocks)
    except ValueError:
        return {"status": "invalid_request"}

    excluded_ids = list(dict.fromkeys(arguments.get("excluded_edge_ids", [])))

    def no_route(message, *, search_failed=False):
        if not reports_available:
            message += " " + UNVERIFIED
        result = {"status": "no_route", "excluded_edge_ids": excluded_ids, "metric": metric, "message": message,
                "reports_available": reports_available,
                "exclude_conditions": list(dict.fromkeys(excluded_conditions)),
                "exclude_kinds": list(dict.fromkeys(excluded_kinds)),
                "nodes": [], "edges": [], "bypassed_reasons": affected_reasons(graph, blocks, solve, no_route=True)}
        if "stair" in excluded_conditions and not arguments.get("allow_exceptions") and metric != "distance":
            if arguments.get("compare_alternatives") is True:
                result["alternatives"] = []
                for kind, label, path in module.find_alternatives(available, **route_args):
                    route = _route_result(module, graph, path, local, "cost", [], ["stair"],
                                          reports_available, result["bypassed_reasons"], excluded_ids)
                    result["alternatives"].append({
                        "kind": kind, "label": label, "route": route,
                        "includes_stairs": route["metrics"]["stair_sections"] > 0,
                    })
            elif search_failed:
                retry = {k: v for k, v in arguments.items() if k != "compare_alternatives"}
                result["alternative_request"] = FindRouteArgs.model_validate(retry).model_dump(mode="json")
        return result

    def solve(view):
        if route_args["start"] not in view or route_args["end"] not in view:
            raise nx.NodeNotFound
        distance_m = outdoor_distance_m = None
        if metric == "distance":
            path, distance_m = module.find_distance_route(view, route_args["start"], route_args["end"])
        elif metric == "indoor_priority":
            path, outdoor_distance_m = module.find_indoor_priority_route(view, **route_args)
        else:
            try:
                path = module.find_route(view, **route_args)
            except nx.NetworkXNoPath:
                if not arguments.get("allow_exceptions", False) or not (excluded_kinds or excluded_conditions):
                    raise
                path = module.find_route_with_minimal_exceptions(view, **route_args)
        return path, distance_m, outdoor_distance_m

    if route_args["start"] not in available or route_args["end"] not in available:
        return no_route("출발지 또는 도착지가 통제 중입니다.")
    try:
        path, distance_m, outdoor_distance_m = solve(available)
    except nx.NetworkXNoPath:
        if metric == "distance":
            return no_route("이용 가능한 구간 중 거리 정보가 있는 구간만으로 연결되지 않습니다.")
        return no_route("요청한 조건을 만족하는 경로가 없습니다.", search_failed=True)
    except nx.NodeNotFound:
        return {"status": "invalid_request"}
    return _route_result(module, graph, path, local, metric, excluded_kinds, excluded_conditions,
                         reports_available, affected_reasons(graph, blocks, solve), excluded_ids,
                         distance_m, outdoor_distance_m)


def _route_result(module, graph, path, local, metric, excluded_kinds, excluded_conditions,
                  reports_available, reasons, excluded_ids, distance_m=None, outdoor_distance_m=None):
    exception_kinds = ["outdoorPath"] if metric == "indoor_priority" else excluded_kinds
    exception_conditions = [] if metric == "indoor_priority" else excluded_conditions
    edges = []
    for u, v in zip(path, path[1:]):
        edge = module.route_edge(graph, u, v)
        edge.update(EdgeMeasurements.model_validate(graph.edges[u, v]).model_dump())
        edge["schedule_status"] = schedule_status(graph.edges[u, v], local)
        edge["is_exception"] = edge["kind"] in exception_kinds or edge["condition"] in exception_conditions
        edges.append(edge)
    metrics = route_metrics(edges)
    return {
        "status": "ok", "excluded_edge_ids": excluded_ids, "metric": metric, "bypassed_reasons": reasons,
        "exclude_conditions": list(dict.fromkeys(excluded_conditions)),
        "exclude_kinds": list(dict.fromkeys(excluded_kinds)),
        "reports_available": reports_available,
        **({} if reports_available else {"message": UNVERIFIED}),
        "total_cost": sum(
            module.base_edge_cost(graph, u, v, graph.edges[u, v])
            for u, v in zip(path, path[1:])
        ) if metric != "distance" else None,
        "nodes": [module.place_info(graph, node_id) for node_id in path],
        "edges": edges,
        "exception_notice": (exception_notice(edges, exception_kinds, exception_conditions)
                             if any(edge["is_exception"] for edge in edges) else None),
        "metrics": metrics.model_dump(),
        # Distance search retains its existing coordinate fallback outside metrics.
        "distance_m": distance_m if metric == "distance" else metrics.distance_m,
        "outdoor_distance_m": outdoor_distance_m,
        "duration_seconds": metrics.duration_seconds,
    }


def resolve_current_location_place(node_id: str, graph=None) -> Place | None:
    """Return the canonical mapped place for a node ID, or None (fail-closed)."""
    if not isinstance(node_id, str) or not node_id.strip():
        return None
    try:
        module = importlib.import_module("backend.routing")
    except ModuleNotFoundError as exc:
        if exc.name == "backend.routing":
            raise RoutingNotReady from exc
        raise
    if graph is None:
        graph = module.load_graph()
    if node_id not in graph.nodes:
        return None
    node = graph.nodes[node_id]
    if not (isinstance(node.get("name"), str) and node["name"].strip()):
        return None

    def real(value, limit):
        return (isinstance(value, (int, float)) and not isinstance(value, bool)
                and -limit <= value <= limit and math.isfinite(value))

    if not (real(node.get("latitude"), 90) and real(node.get("longitude"), 180)):
        return None
    return Place.model_validate(module.place_info(graph, node_id))


class ToolExecutor:
    """One instance per chat request; never share candidate IDs across users."""

    def __init__(
        self,
        handlers: dict[str, Callable] | None = None,
        *,
        current_location_resolver: Callable[[str], Place | None] | None = None,
    ):
        self.handlers = handlers
        self.current_location_resolver = current_location_resolver
        self.known_avoid_edge_ids: set[str] = set()
        self.known_node_ids: set[str] = set()
        self._started = False
        self.excluded_edge_ids: dict[str, None] = {}
        self.required_exclusions: tuple[set[str], set[str]] = (set(), set())
        self.allow_exceptions: bool | None = None

    def register_current_location(self, node_id: str) -> Place | None:
        resolver = self.current_location_resolver or resolve_current_location_place
        place = resolver(node_id)
        if place is None:
            return None
        place = Place.model_validate(place)
        self._started = True
        self.known_node_ids.add(place.id)
        return place

    def execute(self, name: str, arguments: dict) -> dict:
        # Direct routing clients can pre-seed the complete graph before the first call.
        # Never infer edge permissions from a chat's place searches or current location.
        if not self._started and self.handlers is None and self.known_node_ids and name == "find_route":
            from backend.routing import load_graph
            graph = load_graph()
            if self.known_node_ids == set(graph):
                self.known_avoid_edge_ids.update(data["id"] for _, _, data in graph.edges(data=True))
        self._started = True
        if name not in ARGUMENT_MODELS:
            return {"status": "error", "code": "unknown_tool"}
        try:
            args = ARGUMENT_MODELS[name].model_validate(arguments)
        except ValidationError:
            return {"status": "error", "code": "invalid_arguments"}
        if name == "find_route":
            if not set(args.excluded_edge_ids) <= self.known_avoid_edge_ids | set(self.excluded_edge_ids):
                return {"status": "error", "code": "search_avoid_targets_first"}
            if args.has_distance_conflict:
                return {"status": "error", "code": "distance_with_exclusions"}
            if not {args.start_node_id, args.end_node_id} <= self.known_node_ids:
                return {"status": "error", "code": "search_places_first"}
            kinds, conditions = self.required_exclusions
            if (not kinds <= set(args.exclude_kinds) or not conditions <= set(args.exclude_conditions)
                    or (self.allow_exceptions is False and args.allow_exceptions)):
                return {"status": "error", "code": "constraints_changed"}
            self.excluded_edge_ids.update(dict.fromkeys(args.excluded_edge_ids))
            args.excluded_edge_ids = list(self.excluded_edge_ids)
            self.allow_exceptions = args.allow_exceptions
            kinds.update(args.exclude_kinds)
            conditions.update(args.exclude_conditions)
        try:
            if self.handlers is None:
                raw = call_routing(name, args.model_dump())
            else:
                handler = self.handlers.get(name)
                if handler is None:
                    raise RoutingNotReady
                raw = handler(**args.model_dump(exclude_none=True))
            if name in ("list_recent_reports", "search_avoid_targets"):
                items = raw["reports" if name == "list_recent_reports" else "matches"]
                self.known_avoid_edge_ids.update({edge for item in items for edge in item["avoid_edge_ids"]})
                return raw
            if name == "search_places":
                result = SearchResult.model_validate(raw)
                self.known_node_ids.update(place.id for place in result.matches)
            else:
                result = RouteResult.model_validate(raw)
                result.excluded_edge_ids = list(self.excluded_edge_ids)
                if result.status == "ok":
                    if (result.nodes[0].id, result.nodes[-1].id) != (
                        args.start_node_id, args.end_node_id
                    ):
                        raise ValueError("Route endpoints differ from request")
                    for edge in result.edges:
                        if edge.id in self.excluded_edge_ids:
                            raise ValueError("Route includes a blocked edge")
                        excluded = edge.kind in args.exclude_kinds or edge.condition in args.exclude_conditions
                        indoor_priority = args.metric == "indoor_priority"
                        exception = edge.kind == "outdoorPath" if indoor_priority else excluded
                        if exception != edge.is_exception or (excluded and (indoor_priority or not args.allow_exceptions)):
                            raise ValueError("Route violates requested exclusions")
            # Ensure the provider receives JSON data, never a NetworkX object.
            return json.loads(result.model_dump_json(by_alias=True))
        except StoreUnavailable:
            raise
        except RoutingNotReady:
            return {"status": "error", "code": "routing_not_ready"}
        except (ValidationError, ValueError, TypeError):
            logger.exception("Invalid result from routing tool %s", name)
            return {"status": "error", "code": "invalid_tool_result"}
        except Exception:
            logger.exception("Routing tool %s failed", name)
            return {"status": "error", "code": "tool_failed"}
