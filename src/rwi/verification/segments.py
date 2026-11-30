"""Verification scores per route segment (the Verifiering heatmap).

Each pair is placed by its OBSERVATION point (where the truth was measured),
projected onto the route. Pairs farther than ``tolerance_m`` from the route are
not placed anywhere: a station 30 km off the highway says nothing about a
segment of it. Placed pairs are grouped by ``floor(distance_along / length)``
and scored with :func:`score_pairs`, so every per-segment number uses exactly
the same formulas, buckets and persistence rules as the pooled scores.
"""

from __future__ import annotations

import math
from collections import defaultdict
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import datetime

from rwi.contracts import ForecastObservationPair, Route, VerificationScore
from rwi.core.errors import RouteError
from rwi.route.geometry import project_onto_route
from rwi.verification.metrics import score_pairs

DEFAULT_SEGMENT_LENGTH_M = 100_000.0
"""Default heatmap row: 100 km of route."""

MIN_SEGMENT_LENGTH_M = 1_000.0
DEFAULT_ON_ROUTE_TOLERANCE_M = 5_000.0
"""A pair counts for a segment only if its observation point is this close to the road."""


@dataclass(frozen=True)
class SegmentScoring:
    """Per-segment scores plus how many pairs could not be placed on the route."""

    scores: list[VerificationScore] = field(default_factory=list)
    placed: int = 0
    off_route: int = 0


def score_pairs_by_segment(
    pairs: Sequence[ForecastObservationPair],
    *,
    route: Route,
    variable: str,
    unit: str,
    segment_length_m: float = DEFAULT_SEGMENT_LENGTH_M,
    tolerance_m: float = DEFAULT_ON_ROUTE_TOLERANCE_M,
    lead_time_buckets_s: Sequence[tuple[float, float]] | None = None,
    now: datetime | None = None,
) -> SegmentScoring:
    """Return DERIVED scores per [start, end) route segment of the observation points.

    Scores are sorted by segment start, then as :func:`score_pairs` sorts them.
    Each carries ``route_id``/``route_segment_m`` and says so in its provenance.
    """
    if not math.isfinite(segment_length_m) or segment_length_m < MIN_SEGMENT_LENGTH_M:
        raise ValueError(f"segment_length_m must be >= {MIN_SEGMENT_LENGTH_M:.0f} m")
    if not math.isfinite(tolerance_m) or tolerance_m < 0.0:
        raise ValueError("tolerance_m must be a finite, non-negative distance")

    mine = [p for p in pairs if p.variable == variable]
    total = route.total_distance_m
    groups: dict[int, list[ForecastObservationPair]] = defaultdict(list)
    off_route = 0
    for p in mine:
        try:
            proj = project_onto_route(route, p.observation_point, tolerance_m=tolerance_m)
        except RouteError:
            off_route += 1
            continue
        if not proj.is_on_route:
            off_route += 1
            continue
        along = min(max(proj.distance_along_m, 0.0), total)
        index = int(along // segment_length_m)
        if along >= total and index > 0 and index * segment_length_m >= total:
            index -= 1  # the route's end point belongs to the last segment
        groups[index].append(p)

    scores: list[VerificationScore] = []
    for index in sorted(groups):
        start = index * segment_length_m
        end = min(start + segment_length_m, total)
        for s in score_pairs(
            groups[index],
            variable=variable,
            unit=unit,
            lead_time_buckets_s=lead_time_buckets_s,
            now=now,
        ):
            processing = (
                f"{s.provenance.processing}; segment route={route.id} "
                f"[{start / 1000:.0f}, {end / 1000:.0f}) km by observation point, "
                f"on-route tolerance {tolerance_m:.0f} m"
            )
            scores.append(
                s.model_copy(
                    update={
                        "route_id": route.id,
                        "route_segment_m": (start, end),
                        "provenance": s.provenance.model_copy(update={"processing": processing}),
                    }
                )
            )
    return SegmentScoring(
        scores=scores, placed=sum(len(g) for g in groups.values()), off_route=off_route
    )
