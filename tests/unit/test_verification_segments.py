"""Per-route-segment verification: placement by observation point, off-route exclusion."""

from __future__ import annotations

from collections.abc import Iterator
from datetime import UTC, datetime, timedelta

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from rwi.api.app import create_app
from rwi.api.deps import get_route_repository
from rwi.contracts import ForecastObservationPair, Route, RouteWaypoint
from rwi.core.geo import GeoPoint, destination_point, geodesic_distance_m
from rwi.core.provenance import DataKind, Provenance
from rwi.core.timebase import TimeWindow
from rwi.verification import verify
from rwi.verification.segments import score_pairs_by_segment

T0 = datetime(2027, 8, 1, tzinfo=UTC)
NOW = datetime(2027, 8, 20, tzinfo=UTC)
H = 3600.0
START = GeoPoint(latitude_deg=-20.0, longitude_deg=130.0)


def make_route(length_m: float = 300_000.0) -> Route:
    end = destination_point(START, 0.0, length_m)
    total = geodesic_distance_m(START, end)
    return Route(
        id="ns",
        name="ns",
        waypoints=[
            RouteWaypoint(point=START, cumulative_distance_m=0.0),
            RouteWaypoint(point=end, cumulative_distance_m=total),
        ],
        total_distance_m=total,
        provenance=Provenance(
            provider="test",
            dataset="synthetic",
            kind=DataKind.SIMULATION,
            retrieved_at_utc=T0,
        ),
        source_description="synthetic straight test route",
    )


def at(along_m: float, *, off_m: float = 0.0) -> GeoPoint:
    p = destination_point(START, 0.0, along_m)
    return destination_point(p, 90.0, off_m) if off_m else p


def pairs_at(point: GeoPoint, n: int, error: float) -> list[ForecastObservationPair]:
    out = []
    for k in range(n):
        valid = T0 + timedelta(hours=k)
        out.append(
            ForecastObservationPair(
                variable="temperature_2m",
                valid_time_utc=valid,
                forecast_value=20.0 + error,
                observed_value=20.0,
                lead_time_s=8 * H,
                provider="open-meteo",
                model_name="ecmwf_ifs025",
                forecast_point=point,
                observation_point=point,
                separation_m=0.0,
                time_offset_s=0.0,
                forecast_recorded_at_utc=valid - timedelta(hours=8),
            )
        )
    return out


def test_pairs_are_grouped_by_segment_of_observation_point() -> None:
    route = make_route()
    pairs = (
        pairs_at(at(10_000), 4, 1.0)
        + pairs_at(at(60_000), 2, 3.0)  # same 0-100 km segment: MAE (4*1 + 2*3)/6
        + pairs_at(at(250_000), 3, -2.0)
        + pairs_at(at(150_000, off_m=20_000), 5, 9.0)  # 20 km off the road
    )
    out = score_pairs_by_segment(
        pairs, route=route, variable="temperature_2m", unit="degC", now=NOW
    )
    assert out.placed == 9
    assert out.off_route == 5
    assert [s.route_segment_m for s in out.scores] == [
        (0.0, 100_000.0),
        (200_000.0, pytest.approx(route.total_distance_m)),
    ]
    first, last = out.scores
    assert first.sample_count == 6
    assert first.mean_absolute_error == pytest.approx(10.0 / 6.0)
    assert last.sample_count == 3
    assert last.bias == pytest.approx(-2.0)
    for s in out.scores:
        assert s.route_id == "ns"
        assert s.provenance.kind is DataKind.DERIVED
        assert "segment route=ns" in (s.provenance.processing or "")


def test_route_end_point_belongs_to_last_segment() -> None:
    route = make_route(200_000.0)
    out = score_pairs_by_segment(
        pairs_at(route.waypoints[-1].point, 2, 1.0),
        route=route,
        variable="temperature_2m",
        unit="degC",
        now=NOW,
    )
    (only,) = out.scores
    assert only.route_segment_m is not None
    assert only.route_segment_m[0] == pytest.approx(100_000.0)


@pytest.mark.parametrize("length", [0.0, 500.0, float("nan")])
def test_rejects_degenerate_segment_length(length: float) -> None:
    with pytest.raises(ValueError):
        score_pairs_by_segment(
            [], route=make_route(), variable="temperature_2m", unit="degC", segment_length_m=length
        )


class _Archive:
    def __init__(self, pairs: list[ForecastObservationPair]) -> None:
        self._pairs = pairs
        self.closed = False

    def pairs(
        self, *, variable: str, period: TimeWindow | None = None, provider: str | None = None
    ) -> list[ForecastObservationPair]:
        return [p for p in self._pairs if p.variable == variable]

    def close(self) -> None:
        self.closed = True


def test_verify_keeps_pooled_scores_apart_from_segment_scores() -> None:
    pairs = pairs_at(at(10_000), 4, 1.0) + pairs_at(at(250_000, off_m=30_000), 3, 5.0)
    report = verify(
        _Archive(pairs),  # type: ignore[arg-type]
        variables=["temperature_2m"],
        now=NOW,
        route=make_route(),
    )
    (pooled,) = report.scores
    assert pooled.sample_count == 7  # every pair, placed or not
    assert pooled.route_segment_m is None
    (seg,) = report.segment_scores
    assert seg.sample_count == 4
    assert any("3 pair(s) observed more than" in n for n in report.notes)


def test_verify_without_route_has_no_segment_scores() -> None:
    report = verify(
        _Archive(pairs_at(at(10_000), 3, 1.0)),  # type: ignore[arg-type]
        variables=["temperature_2m"],
        now=NOW,
    )
    assert report.segment_scores == []


class _Repo:
    def get(self, route_id: str) -> Route:
        if route_id != "ns":
            raise HTTPException(status_code=404, detail=f"unknown route {route_id!r}")
        return make_route()


@pytest.fixture
def client(monkeypatch: pytest.MonkeyPatch) -> Iterator[TestClient]:
    pairs = pairs_at(at(10_000), 4, 1.0)
    monkeypatch.setattr("rwi.archive.open_archive", lambda _s: _Archive(pairs))
    app = create_app()
    app.dependency_overrides[get_route_repository] = _Repo
    with TestClient(app) as c:
        yield c


def test_endpoint_adds_segment_scores_for_a_route(client: TestClient) -> None:
    r = client.get(
        "/api/forecast/verification",
        params={"variables": "temperature_2m", "route_id": "ns", "segment_km": 50},
    )
    assert r.status_code == 200
    body = r.json()
    assert len(body["scores"]) == 1
    (seg,) = body["segment_scores"]
    assert seg["route_id"] == "ns"
    assert seg["route_segment_m"] == [0.0, 50_000.0]


def test_endpoint_without_route_and_unknown_route(client: TestClient) -> None:
    plain = client.get("/api/forecast/verification", params={"variables": "temperature_2m"})
    assert plain.json()["segment_scores"] == []
    missing = client.get("/api/forecast/verification", params={"route_id": "nope"})
    assert missing.status_code == 404
