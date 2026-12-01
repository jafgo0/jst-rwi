"""Open-Meteo Single Runs API (`run=`): one exact frozen run, ADR 0019. No network."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
import respx

from rwi.config import Settings
from rwi.core.errors import CapabilityNotSupportedError, ProviderUnavailableError
from rwi.core.geo import GeoPoint
from rwi.core.provenance import DataKind
from rwi.providers.openmeteo import SINGLE_RUN_DATASET, OpenMeteoProvider

SINGLE_URL = "https://single-runs-api.open-meteo.com/v1/forecast"
NOW = datetime(2026, 11, 20, 9, 0, tzinfo=UTC)
INIT = datetime(2026, 11, 10, 18, 0, tzinfo=UTC)
DARWIN = GeoPoint(latitude_deg=-12.4634, longitude_deg=130.8456, elevation_m=30.0)
VARS = ["temperature_2m", "wind_speed_10m", "ghi"]


async def _no_sleep(_: float) -> None:
    return None


def make(tmp_path: Path) -> OpenMeteoProvider:
    st = Settings(
        _env_file=None,
        cache_dir=tmp_path / "cache",
        http_retries=1,
        http_backoff_s=0.0,
        allow_network=True,
    )
    return OpenMeteoProvider(st, clock=lambda: NOW, sleep=_no_sleep)


def payload(first: datetime = INIT, hours: int = 3) -> dict[str, Any]:
    times = [first + timedelta(hours=h) for h in range(hours + 1)]
    return {
        "latitude": -12.5,
        "longitude": 130.875,
        "elevation": 0.0,  # what the Single Runs API really returns
        "utc_offset_seconds": 0,
        "timezone": "GMT",
        "hourly_units": {
            "time": "iso8601",
            "temperature_2m": "°C",
            "wind_speed_10m": "km/h",
            "shortwave_radiation": "W/m²",
        },
        "hourly": {
            "time": [t.strftime("%Y-%m-%dT%H:%M") for t in times],
            "temperature_2m": [30.0 + h for h in range(len(times))],
            "wind_speed_10m": [36.0] * len(times),
            "shortwave_radiation": [0.0] * len(times),
        },
    }


@respx.mock
async def test_fetches_the_exact_run_from_the_single_runs_host(tmp_path: Path) -> None:
    route = respx.get(SINGLE_URL).respond(200, json=payload())
    async with make(tmp_path) as p:
        s = await p.fetch_single_run(DARWIN, INIT, VARS, forecast_hours=3)

    q = dict(route.calls.last.request.url.params)
    assert q["run"] == "2026-11-10T18:00"
    assert (q["start_hour"], q["end_hour"]) == ("2026-11-10T18:00", "2026-11-10T21:00")
    assert q["models"] == "ecmwf_ifs"
    assert s.dataset == SINGLE_RUN_DATASET
    assert s.kind is DataKind.FORECAST
    assert s.model_name == "ecmwf_ifs"
    assert s.model_init_time_utc == INIT
    assert s.steps[0].valid_time_utc == INIT
    assert len(s.steps) == 4
    assert s.steps[0].value("wind_speed_10m") == pytest.approx(10.0)
    prov = s.steps[1].values["temperature_2m"].provenance
    assert prov.model_init_time_utc == INIT
    assert prov.dataset == SINGLE_RUN_DATASET
    assert "ADR 0019" in (prov.notes or "")


@respx.mock
async def test_elevation_zero_is_stored_as_unknown_and_no_metadata_is_requested(
    tmp_path: Path,
) -> None:
    respx.get(SINGLE_URL).respond(200, json=payload())
    async with make(tmp_path) as p:
        s = await p.fetch_single_run(DARWIN, INIT, VARS, forecast_hours=3)

    assert s.point.elevation_m is None
    assert "elevation" in (s.steps[0].values["ghi"].provenance.processing or "")
    assert len(respx.calls) == 1  # no Metadata API call: the run is known exactly


@respx.mock
async def test_each_run_has_its_own_cache_entry(tmp_path: Path) -> None:
    later = INIT + timedelta(hours=6)
    route = respx.get(SINGLE_URL)
    route.side_effect = lambda request: respx.MockResponse(
        200,
        json=payload(INIT if request.url.params["run"] == "2026-11-10T18:00" else later),
    )
    async with make(tmp_path) as p:
        a = await p.fetch_single_run(DARWIN, INIT, VARS, forecast_hours=3)
        b = await p.fetch_single_run(DARWIN, later, VARS, forecast_hours=3)
        a2 = await p.fetch_single_run(DARWIN, INIT, VARS, forecast_hours=3)

    assert (a.model_init_time_utc, b.model_init_time_utc) == (INIT, later)
    assert a2.model_init_time_utc == INIT
    assert route.call_count == 2  # the repeat of the first run came from the cache


@respx.mock
async def test_a_response_that_does_not_start_at_the_init_is_refused(tmp_path: Path) -> None:
    respx.get(SINGLE_URL).respond(200, json=payload(first=INIT + timedelta(hours=1)))
    async with make(tmp_path) as p:
        with pytest.raises(ProviderUnavailableError, match="not the run's init"):
            await p.fetch_single_run(DARWIN, INIT, VARS, forecast_hours=3)


@pytest.mark.parametrize(
    ("init", "hours", "match"),
    [
        (INIT + timedelta(minutes=30), 3, "on the hour"),
        (datetime(2024, 3, 13, 18, tzinfo=UTC), 3, "2024-03-14"),
        (INIT, 0, "1..360"),
        (INIT, 361, "1..360"),
    ],
)
@respx.mock
async def test_invalid_requests_are_refused_without_a_call(
    tmp_path: Path, init: datetime, hours: int, match: str
) -> None:
    route = respx.get(SINGLE_URL).respond(200, json=payload())
    async with make(tmp_path) as p:
        with pytest.raises(CapabilityNotSupportedError, match=match):
            await p.fetch_single_run(DARWIN, init, VARS, forecast_hours=hours)
    assert route.call_count == 0


def test_capabilities_list_the_single_run_dataset(tmp_path: Path) -> None:
    assert SINGLE_RUN_DATASET in make(tmp_path).capabilities.datasets
