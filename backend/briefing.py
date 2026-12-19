"""Stateless, short-lived route copy. Only signed sentence choices reach Gemini."""

import base64
import hmac
import json
import os
import secrets
import time
from collections import deque
from threading import Lock
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

MAX_TOKEN = 4096
TTL_SECONDS = 120


class BriefingRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    token: str = Field(max_length=MAX_TOKEN, pattern=r"^[A-Za-z0-9_-]+\.[0-9a-f]{64}$")


class Briefing(BaseModel):
    lines: list[str] = Field(min_length=2, max_length=3)
    source: Literal["fallback", "gemini"] = "fallback"
    token: str | None = None


def floor_label(floor):
    return f"지하 {-floor}층" if floor < 0 else f"{floor}층"


def elevator_choices(route, affected_buildings):
    """Prefer a rerouted building, then the largest confirmed floor change."""
    rides = []
    named = None
    for i, lift in enumerate(route.nodes):
        if lift.kind != "elevator" or not (0 < i < len(route.nodes) - 1):
            continue
        if any(edge.condition != "elevator" for edge in route.edges[i - 1:i + 1]):
            continue
        named = named or lift.name
        start, end = route.nodes[i - 1], route.nodes[i + 1]
        if (not lift.building_id or not start.building_id == lift.building_id == end.building_id
                or start.floor is None or end.floor is None or start.floor == end.floor):
            continue
        rank = (lift.building_id in affected_buildings, abs(end.floor - start.floor))
        rides.append((rank, lift.name, start.floor, end.floor))
    if rides:
        _, name, start, end = max(rides, key=lambda ride: ride[0])
        floors = f"{floor_label(start)}에서 {floor_label(end)}으로"
        direction = "올라가요" if end > start else "내려가요"
        return (f"{name}를 타고 {floors} {direction}.", f"{name}로 {floors} 이동해요.")
    if named:
        return (f"{named}를 이용해요.", f"{named}를 타고 이동해요.")
    return None


def detour_choices(blocks, graph):
    affected_buildings = set()
    endpoints = {edge.get("id"): (u, v) for u, v, edge in graph.edges(data=True)}
    reasons = []
    for block in blocks:
        ids = (block.target_id,) if block.target_type == "node" else endpoints.get(block.target_id, ())
        nodes = [graph.nodes[node] for node in ids if node in graph]
        affected_buildings.update(node.get("buildingId") for node in nodes)
        name = " ↔ ".join(node["name"] for node in nodes if node.get("name"))
        if block.reason == "사용자 제외" and 0 < len(name) <= 90 and name.isprintable() and len(blocks) == 1:
            label = f"직접 제외한 {name} 구간"
            return (f"{label}을 피해 가요.", f"{label}을 피해 우회해요."), affected_buildings
        reasons.append(f"{name} {block.reason}" if name else block.reason)
    reason = " · ".join(dict.fromkeys(reasons))
    if len(reason) > 90 or not reason.isprintable():
        reason = "통제 또는 제외 구간"
    return (f"‘{reason}’ 때문에 우회해요.", f"우회 사유는 ‘{reason}’입니다."), affected_buildings


def sentence_choices(route, graph):
    if not route.edges:
        return [
            ("출발지와 도착지가 같아요.", "출발지와 도착지가 같은 곳이에요."),
            ("이동할 구간이 없어요.", "따로 이동할 필요가 없어요."),
        ]

    metrics = route.metrics
    stairs = sum(edge.condition == "stair" for edge in route.edges)
    if route.metric == "distance":
        if metrics and metrics.distance_m is not None:
            distance = format_measurement(metrics.distance_m)
            choices = [(f"총 {distance}m를 걷는 최단 경로예요.", f"최단 경로의 총 거리는 {distance}m예요.")]
        else:
            choices = [("거리 기준으로 가장 짧은 경로예요.", "이동 거리가 가장 짧은 길이에요.")]
    elif route.metric == "indoor_priority":
        outdoor = sum(edge.kind == "outdoorPath" for edge in route.edges)
        if outdoor:
            distance = f" 약 {round(route.outdoor_distance_m)}m" if route.outdoor_distance_m is not None else ""
            choices = [(f"실외 구간 {outdoor}개를{distance} 걸어요.",
                        f"실외 구간 {outdoor}개를{distance} 이동해요.")]
        else:
            choices = [("실내로만 이동하는 경로예요.", "모든 구간이 실내에 있어요.")]
    elif stairs:
        label = f"계단 구간 {stairs}개"
        if metrics and metrics.stairs_count is not None:
            choices = [(f"{label}에 총 {metrics.stairs_count}단이 있어요.",
                        f"{label}를 지나며 총 {metrics.stairs_count}단을 이동해요.")]
        else:
            choices = [(f"{label}가 있어요.", f"{label}를 지나가요.")]
    else:
        choices = [("계단이 없는 경로예요.", "계단 없이 이동할 수 있어요.")]

    affected_buildings = set()
    if route.bypassed_reasons:
        detour, affected_buildings = detour_choices(route.bypassed_reasons, graph)
        choices.append(detour)
    ride = elevator_choices(route, affected_buildings)
    if ride:
        choices.append(ride)

    details = []
    if metrics:
        if route.metric != "distance" and metrics.distance_m is not None:
            details.append(f"총 {format_measurement(metrics.distance_m)}m")
        if metrics.indoor_ratio is not None:
            details.append(f"실내 {metrics.indoor_ratio:.2%}".replace(".00%", "%"))
        if metrics.duration_seconds is not None:
            details.append(f"소요 시간 {format_measurement(metrics.duration_seconds)}초")
    if details and len(choices) < 3:
        summary = " · ".join(details)
        choices.append((f"이동 정보는 {summary}입니다.", f"이 경로는 {summary}입니다."))
    elif ride:
        return choices
    elif any(edge.condition == "elevator" for edge in route.edges):
        choices.append(("엘리베이터를 이용해요.", "엘리베이터를 타고 이동해요."))
    elif any(edge.condition == "slope" for edge in route.edges):
        choices.append(("경사 구간이 있어요.", "경사 구간을 지나가요."))
    else:
        count = len(route.edges)
        choices.append((f"총 {count}개 구간을 이동해요.", f"이동 구간은 모두 {count}개예요."))
    return choices


def format_measurement(value):
    return str(value).removesuffix(".0")


def signature(payload, key):
    signing_key = hmac.digest(key.encode(), b"dan-gil/briefing/v1", "sha256")
    return hmac.digest(signing_key, payload.encode(), "sha256").hex()


def default_briefing(route, graph):
    choices = sentence_choices(route, graph)
    result = Briefing(lines=[pair[0] for pair in choices])
    key = os.getenv("GEMINI_API_KEY", "").strip()
    if key and os.getenv("GEMINI_MODEL", "").strip():
        data = [int(time.time()) + TTL_SECONDS, secrets.token_hex(12), choices]
        payload = base64.urlsafe_b64encode(json.dumps(data, ensure_ascii=False).encode()).decode().rstrip("=")
        token = f"{payload}.{signature(payload, key)}"
        if len(token) <= MAX_TOKEN:
            result.token = token
    return result


def verified_choices(token, key):
    payload, mac = token.split(".")
    if not key or not hmac.compare_digest(mac, signature(payload, key)):
        return None
    expires, _, choices = json.loads(base64.urlsafe_b64decode(payload + "==="))
    return choices if time.time() < expires else None


# Best-effort per-process spend cap. Token verification does not depend on this state.
_requests = deque()
_lock = Lock()


def reserve_call(token):
    now = time.monotonic()
    mac = token.rsplit(".", 1)[1]
    with _lock:
        while _requests and _requests[0][0] <= now - TTL_SECONDS:
            _requests.popleft()
        if len(_requests) >= 30 or any(previous == mac for _, previous in _requests):
            return False
        _requests.append((now, mac))
        return True
