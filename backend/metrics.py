"""Recorded route measurements for /api/routes and chat's route.metrics.

Distances are meters, durations seconds, indoor_ratio a fraction in [0, 1].
A stair section is one stair edge, stairs_count counts individual steps.
slope_level is flat, gentle, steep, or a nonnegative integer (larger means steeper).
Missing inputs invalidate only dependent totals. No avoided step count is
reported because a comparable baseline route is not supplied.
"""

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field

Measurement = Annotated[float, Field(strict=True, ge=0, allow_inf_nan=False)]
Count = Annotated[int, Field(strict=True, ge=0)]


class EdgeMeasurements(BaseModel):
    distance_m: Measurement | None = None
    duration_seconds: Measurement | None = None
    stairs_count: Count | None = None
    slope_level: Count | Literal["flat", "gentle", "steep"] | None = None


class RouteMetrics(BaseModel):
    model_config = ConfigDict(extra="forbid")

    distance_m: Measurement | None
    indoor_distance_m: Measurement | None
    indoor_ratio: Measurement | None = Field(le=1)
    duration_seconds: Measurement | None
    stair_sections: Count
    stairs_count: Count | None


def complete_sum(edges, field):
    total = 0
    for edge in edges:
        value = edge.get(field)
        if value is None:
            return None
        total += value
    return total


def route_metrics(edges):
    """Use only registered measurements, never search costs or coordinates."""
    indoor = [edge for edge in edges if edge["kind"] == "indoorPath"]
    stairs = [edge for edge in edges if edge["condition"] == "stair"]
    distance = complete_sum(edges, "distance_m")
    inside = complete_sum(indoor, "distance_m")
    return RouteMetrics(
        distance_m=distance,
        indoor_distance_m=inside,
        indoor_ratio=inside / distance if distance else None,
        duration_seconds=complete_sum(edges, "duration_seconds"),
        stair_sections=len(stairs),
        stairs_count=complete_sum(stairs, "stairs_count"),
    )
