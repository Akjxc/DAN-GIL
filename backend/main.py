import hmac
import os

from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from pydantic import StrictBool, ValidationError

from backend.agent import AgentUnavailable, ChatRequest, ChatResponse, enrich_briefing, run_chat
from backend.briefing import MAX_TOKEN, Briefing, BriefingRequest, default_briefing, verified_choices
from backend.tools import FindRouteArgs, RouteResult, call_routing, resolve_current_location_place
from backend.graph import load_graph
from backend.reports import (
    UNVERIFIED, RateLimited, Report, ReportNotFound, ReportRequest, ResolveReportRequest,
    StoreUnavailable, get_store, reports_disabled,
)
from backend.restrictions import known_edge_ids
from backend.routing import endpoint_info, is_route_endpoint, place_info

app = FastAPI()


class RouteRequest(FindRouteArgs):
    # Deliberately absent from the model's find_route tool.
    compare_alternatives: StrictBool = False


@app.exception_handler(StoreUnavailable)
async def reports_unavailable(request: Request, exc: StoreUnavailable):
    return JSONResponse(status_code=503, headers={"Cache-Control": "no-store"},
                        content={"detail": {"code": "reports_unavailable",
                                            "message": "현재 통제 제보를 확인할 수 없습니다."}})


def report_client(request: Request):
    token = os.getenv("DANGIL_REPORTS_ORIGIN_TOKEN")
    if token:
        supplied = request.headers.get("authorization", "")
        if not hmac.compare_digest(supplied.encode(), f"Bearer {token}".encode()):
            raise HTTPException(401, detail={"code": "unauthorized"})
        return request.headers.get("x-report-client") or "unknown"
    return request.client.host if request.client else "unknown"


@app.post("/api/reports")
def report(body: ReportRequest, request: Request) -> Report:
    client = report_client(request)
    if not body.known_target(load_graph()):
        raise HTTPException(400, detail={"code": "unknown_target"})
    try:
        return get_store().register(body, client)
    except RateLimited:
        raise HTTPException(429, detail={"code": "report_rate_limited"},
                            headers={"Retry-After": "60"}) from None


@app.post("/api/reports/resolve")
def resolve_report(body: ResolveReportRequest, request: Request) -> list[Report]:
    client = report_client(request)
    if not body.known_target(load_graph()):
        raise HTTPException(400, detail={"code": "unknown_target"})
    try:
        return get_store().resolve(body, client)
    except RateLimited:
        raise HTTPException(429, detail={"code": "report_rate_limited"},
                            headers={"Retry-After": "60"}) from None
    except ReportNotFound:
        raise HTTPException(404, detail={"code": "report_not_found",
                                         "message": "해제할 활성 또는 최근 제보가 없습니다."}) from None


@app.get("/api/blocks")
def blocks(request: Request, response: Response, active_only: bool = False) -> list[Report]:
    report_client(request)
    response.headers["Cache-Control"] = "no-store"
    return get_store().active() if active_only else get_store().recent()


@app.get("/api/places")
def places(endpoints_only: bool = False):
    graph = load_graph()
    if endpoints_only:
        return [endpoint_info(graph, node_id) for node_id in graph if is_route_endpoint(graph, node_id)]
    return [place_info(graph, node_id) for node_id, node in graph.nodes(data=True) if "name" in node]


@app.post("/api/routes")
def routes(request: RouteRequest):
    if getattr(request, "compare_alternatives", False) and (
        "stair" not in request.exclude_conditions or request.allow_exceptions
    ):
        raise HTTPException(status_code=422, detail="계단 제외 조건을 유지해야 비교할 수 있습니다.")
    if request.has_distance_conflict:
        raise HTTPException(status_code=422, detail="거리 기준 탐색은 별도의 회피 조건을 받지 않습니다.")
    graph = load_graph()
    result = call_routing("find_route", request.model_dump(), graph=graph)
    if result["status"] == "invalid_request":
        raise HTTPException(status_code=400, detail="출발지, 도착지 또는 제외 구간 ID가 올바르지 않습니다.")
    for candidate in result.get("alternatives", []):
        _map_route(candidate["route"], graph)
    if result["status"] == "ok":
        _map_route(result, graph)
    return result


def _map_route(result, graph):
    result["briefing"] = default_briefing(RouteResult.model_validate(result), graph).model_dump()
    path = [node["id"] for node in result["nodes"]]
    result["nodes"] = [dict(graph.nodes[node_id]) for node_id in path]
    if result["metric"] == "distance":
        result["edges"] = [
            {**graph.edges[edge["from"], edge["to"]], **edge} for edge in result["edges"]
        ]
        result["distance_basis"] = "registered_distance_or_endpoint_coordinates"
        return
    result["cost"] = result["total_cost"]
    result["cost_basis"] = "condition_demo_cost"


@app.post("/api/briefing", openapi_extra={"requestBody": {
    "required": True, "content": {"application/json": {"schema": BriefingRequest.model_json_schema()}},
}})
async def briefing(request: Request, response: Response) -> Briefing:
    response.headers["Cache-Control"] = "no-store"
    # Bound chunked requests too, and never echo signed input in validation errors.
    raw = bytearray()
    async for chunk in request.stream():
        if len(raw) + len(chunk) > MAX_TOKEN + 128:
            raise HTTPException(413, detail={"code": "briefing_too_large"})
        raw.extend(chunk)
    try:
        body = BriefingRequest.model_validate_json(raw)
    except ValidationError:
        raise HTTPException(422, detail={"code": "invalid_briefing_request"}) from None
    key = os.getenv("GEMINI_API_KEY", "").strip()
    choices = verified_choices(body.token, key)
    if not choices:
        raise HTTPException(404, detail={"code": "briefing_unavailable"})
    return await enrich_briefing(body.token, choices, key)


@app.get("/api/health")
def health():
    return {"status": "ok"}


@app.post("/api/chat", response_model=ChatResponse)
def chat(request: ChatRequest):
    if request.route_edge_ids and not known_edge_ids(load_graph(), request.route_edge_ids):
        raise HTTPException(status_code=400, detail={"code": "unknown_route_edge"})
    if request.excluded_edge_ids and not known_edge_ids(load_graph(), request.excluded_edge_ids):
        raise HTTPException(status_code=400, detail="제외 구간 ID가 올바르지 않습니다.")
    if request.current_location_node_id is not None:
        if resolve_current_location_place(request.current_location_node_id, load_graph()) is None:
            raise HTTPException(
                status_code=400,
                detail={
                    "code": "unknown_current_location",
                    "message": "현재 위치 지점 ID가 올바르지 않습니다.",
                },
            )
    try:
        reply = run_chat(request)
        if reply.status == "route" and reply.route and reply.route.status == "ok":
            reply.route.briefing = default_briefing(reply.route, load_graph())
        if reports_disabled() and UNVERIFIED not in reply.message:
            reply.message += " " + UNVERIFIED
        return reply
    except AgentUnavailable as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"code": exc.code, "message": exc.message},
        ) from exc
