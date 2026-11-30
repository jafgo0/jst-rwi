"""Ensemble P10/P90 net-power band along a trajectory (ADR 0018)."""

import asyncio
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest

from rwi.api.integration import power_band_along_trajectory, power_estimates_along_trajectory
from rwi.contracts import (
    EnsembleForecast,
    RouteWeatherSample,
    Trajectory,
    TrajectoryPoint,
    WeatherSeries,
    WeatherStep,
)
from rwi.core.geo import GeoPoint
from rwi.core.provenance import DataKind, Provenance, measured

# Test fixture only: a point on the Stuart Highway near Tennant Creek, local noon.
NOON = datetime(2027, 8, 24, 3, 0, tzinfo=UTC)
HERE = GeoPoint(latitude_deg=-19.65, longitude_deg=134.19)


def _prov(point: GeoPoint, t: datetime, provider: str = "stub") -> Provenance:
    return Provenance(
        provider=provider,
        dataset="forecast",
        kind=DataKind.FORECAST,
        retrieved_at_utc=NOON - timedelta(hours=6),
        valid_time_utc=t,
        point=point,
    )


def _trajectory(n: int = 3) -> Trajectory:
    points = [
        TrajectoryPoint(
            distance_m=i * 60_000.0,
            point=GeoPoint(latitude_deg=HERE.latitude_deg - 0.5 * i, longitude_deg=134.19),
            eta_utc=NOON + timedelta(minutes=45 * i),
            heading_deg=180.0,
            speed_mps=22.0,
        )
        for i in range(n)
    ]
    return Trajectory(
        route_id="test",
        generated_at_utc=NOON,
        points=points,
        provenance=Provenance(
            provider="rwi", dataset="trajectory", kind=DataKind.SIMULATION,
            retrieved_at_utc=NOON, valid_time_utc=NOON,
        ),
    )


def _sample(tp: TrajectoryPoint, ghi: float = 700.0) -> RouteWeatherSample:
    prov = _prov(tp.point, tp.eta_utc)
    return RouteWeatherSample(
        trajectory_point=tp,
        series_point=tp.point,
        values={
            "ghi": measured("ghi", ghi, prov),
            "temperature_2m": measured("temperature_2m", 28.0, prov),
            "wind_speed_10m": measured("wind_speed_10m", 4.0, prov),
        },
    )


def _member(point: GeoPoint, ghi: float) -> WeatherSeries:
    steps = []
    t = NOON - timedelta(hours=2)
    while t <= NOON + timedelta(hours=10):
        steps.append(
            WeatherStep(
                valid_time_utc=t,
                values={"ghi": measured("ghi", ghi, _prov(point, t, "open-meteo"))},
            )
        )
        t += timedelta(hours=1)
    return WeatherSeries(
        point=point, requested_point=point, provider="open-meteo", dataset="ensemble",
        kind=DataKind.FORECAST, retrieved_at_utc=NOON - timedelta(hours=6),
        temporal_resolution_s=3600.0, steps=steps,
    )


class _Caps:
    supports_ensemble = True


class _FakeEnsemble:
    capabilities = _Caps()

    def __init__(self, members: int = 51, fail: bool = False) -> None:
        self.members = members
        self.fail = fail
        self.calls: list[tuple[GeoPoint, str | None]] = []

    async def fetch_ensemble(
        self, point: GeoPoint, _w: Any, variables: list[str], *, models: str | None = None
    ) -> EnsembleForecast:
        assert variables == ["ghi"]
        self.calls.append((point, models))
        if self.fail:
            raise TimeoutError("slow")
        spread = [300.0 + 600.0 * i / max(1, self.members - 1) for i in range(self.members)]
        return EnsembleForecast(
            point=point, provider="open-meteo", model_name=models,
            retrieved_at_utc=NOON - timedelta(hours=6),
            members=[_member(point, g) for g in spread],
        )


def _run(provider: Any, n: int = 3, **kw: Any) -> tuple[list[Any], list[str]]:
    traj = _trajectory(n)
    samples = [_sample(tp) for tp in traj.points]
    return asyncio.run(power_band_along_trajectory(traj, samples, provider, **kw))


def test_band_is_ordered_physical_model_and_uncalibrated() -> None:
    fake = _FakeEnsemble()
    bands, notes = _run(fake)
    assert len(bands) == 3
    for b in bands:
        assert b.variable == "net_power" and b.unit == "W"
        assert 0.0 <= b.p10 < b.p50 < b.p90
        assert b.interval_probability is None
        assert b.ml_derived is False
        assert b.provenance.kind is DataKind.PHYSICAL_MODEL
        assert b.provenance.valid_time_utc == b.valid_time_utc
        assert b.method == "ensemble_ghi_propagation:ecmwf_ifs025"
    assert all(m == "ecmwf_ifs025" for _, m in fake.calls)
    assert any("not calibrated" in n for n in notes)
    assert any("temperature and wind held" in n for n in notes)


def test_band_median_matches_deterministic_power_at_same_ghi() -> None:
    """Same GHI through the same chain must give the same power: the band and
    the line differ only in their irradiance input."""
    fake = _FakeEnsemble(members=3)  # 300, 600, 900 -> P50 = 600 exactly
    traj = _trajectory(1)
    bands, _ = asyncio.run(
        power_band_along_trajectory(traj, [_sample(traj.points[0])], fake)
    )
    assert bands == []  # 3 members is below the minimum; refuse rather than guess

    fake = _FakeEnsemble(members=11)  # 300..900 step 60 -> P50 = 600
    bands, _ = asyncio.run(
        power_band_along_trajectory(traj, [_sample(traj.points[0])], fake)
    )
    line, _ = power_estimates_along_trajectory(traj, [_sample(traj.points[0], ghi=600.0)])
    assert bands[0].p50 == pytest.approx(line[0].net_power_w, rel=1e-9)


def test_call_budget_spreads_anchors_and_dedups_cells() -> None:
    fake = _FakeEnsemble()
    bands, notes = _run(fake, n=12, max_calls=4)
    assert len(fake.calls) == 4
    assert len(bands) == 12
    assert any("4 ensemble cell(s)" in n for n in notes)

    fake = _FakeEnsemble()
    traj = _trajectory(5)
    same = [tp.model_copy(update={"point": HERE}) for tp in traj.points]
    traj = traj.model_copy(update={"points": same})
    asyncio.run(power_band_along_trajectory(traj, [_sample(tp) for tp in same], fake))
    assert len(fake.calls) == 1


def test_band_absent_without_ensemble_or_on_failure() -> None:
    bands, notes = _run(None)
    assert bands == [] and notes == ["power band: no ensemble provider available"]

    bands, notes = _run(_FakeEnsemble(fail=True))
    assert bands == []
    assert any("unavailable" in n and "TimeoutError" in n for n in notes)


def test_night_point_gives_zero_band() -> None:
    traj = _trajectory(1)
    night = traj.points[0].model_copy(update={"eta_utc": NOON + timedelta(hours=12)})
    traj = traj.model_copy(update={"points": [night]})

    class _NightEnsemble(_FakeEnsemble):
        async def fetch_ensemble(self, point: Any, w: Any, v: Any, *, models: Any = None) -> Any:
            ens = await super().fetch_ensemble(point, w, v, models=models)
            shifted = [
                m.model_copy(
                    update={
                        "steps": [
                            WeatherStep(
                                valid_time_utc=night.eta_utc,
                                values={"ghi": measured(
                                    "ghi", 50.0, _prov(point, night.eta_utc, "open-meteo")
                                )},
                            )
                        ]
                    }
                )
                for m in ens.members
            ]
            return ens.model_copy(update={"members": shifted})

    bands, _ = asyncio.run(
        power_band_along_trajectory(traj, [_sample(night)], _NightEnsemble())
    )
    assert len(bands) == 1
    assert bands[0].p10 == bands[0].p90 == 0.0
