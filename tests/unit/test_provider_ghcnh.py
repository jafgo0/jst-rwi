"""NOAA GHCNh station-year adapter against a hand-built PSV file. No network.

The PSV below is NOT a real NCEI file: it follows the column layout and code tables of the
GHCNh documentation v1.1.0 (Tables 2-3, sky-cover elements) to exercise each rule.
"""

from __future__ import annotations

from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest
import respx

from rwi.config import Settings
from rwi.core.errors import CapabilityNotSupportedError, ProviderUnavailableError
from rwi.core.geo import GeoPoint
from rwi.core.provenance import DataKind, QualityFlag
from rwi.core.timebase import TimeWindow
from rwi.providers.ghcnh import (
    GHCNH_DATASET,
    GHCNH_STATIONS,
    GhcnhProvider,
    _cloud_percent,
    parse_psv,
    qc_rejects,
)

NOW = datetime(2026, 12, 1, 12, 0, tzinfo=UTC)
DARWIN_NTC = GeoPoint(latitude_deg=-12.4719, longitude_deg=130.8458, elevation_m=0.0)
BASE = "https://www.ncei.noaa.gov/oa/global-historical-climatology-network/hourly/access/by-year"
URL_2024 = f"{BASE}/2024/psv/GHCNh_ASN00014015_2024.psv"
URL_2023 = f"{BASE}/2023/psv/GHCNh_ASN00014015_2023.psv"
ALL = [
    "temperature_2m",
    "dew_point_2m",
    "wind_speed_10m",
    "wind_direction_10m",
    "wind_gusts_10m",
    "cloud_cover",
]
ELEMENTS = (
    "temperature",
    "dew_point_temperature",
    "station_level_pressure",  # not mapped: must be trimmed away
    "wind_direction",
    "wind_speed",
    "wind_gust",
    "sky_condition",
)
COMPANIONS = ("Measurement_Code", "Quality_Code", "Report_Type", "Source_Code", "Source_Station_ID")


def _header() -> list[str]:
    cols = ["STATION", "Station_name", "DATE", "Year", "Month", "Day", "Hour", "Minute"]
    cols += ["LATITUDE", "LONGITUDE", "ELEVATION"]
    for e in ELEMENTS:
        cols += [e] + [f"{e}_{c}" for c in COMPANIONS]
    return cols


def _row(date: str, **fields: str) -> str:
    """One PSV line; ``fields`` maps a column name to its text, everything else blank."""
    meta = {
        "STATION": "ASN00014015",
        "Station_name": "DARWIN AIRPORT",
        "DATE": date,
        "LATITUDE": "-12.4239",
        "LONGITUDE": "130.8925",
        "ELEVATION": "30.4",
    }
    return "|".join(fields.get(c, meta.get(c, "")) for c in _header())


def psv(*rows: str) -> str:
    return "\n".join(["|".join(_header()), *rows]) + "\n"


FILE_2024 = psv(
    _row(  # all good: SYNOP with total cover 6 oktas
        "2024-01-01T00:00:00",
        temperature="30.1",
        dew_point_temperature="24.0",
        station_level_pressure="1006.2",
        wind_direction="320",
        wind_direction_Measurement_Code="N-Normal",
        wind_speed="4.1",
        wind_speed_Measurement_Code="N-Normal",
        sky_condition="06;;03",
        sky_condition_Quality_Code="1;1",
    ),
    _row(  # GHCNh QC letter on temperature; calm wind; METAR-only sky (no total)
        "2024-01-01T00:30:00",
        temperature="30.4",
        temperature_Quality_Code="l",
        wind_direction="000",
        wind_direction_Measurement_Code="C-Calm",
        wind_speed="0.0",
        wind_speed_Measurement_Code="C-Calm",
        sky_condition=";;01",
    ),
    _row(  # legacy erroneous (3) temperature; sky obscured (09); gust present
        "2024-01-01T01:00:00",
        temperature="31.0",
        temperature_Quality_Code="3",
        wind_speed="5.0",
        wind_speed_Measurement_Code="N",
        wind_gust="9.3",
        sky_condition="09;;",
    ),
    _row("2024-01-01T01:00:00", temperature="99.0"),  # duplicate time: first row wins
    _row(  # Beaufort-estimated wind is not an instrument mean
        "2024-01-01T02:00:00",
        temperature="32.0",
        wind_speed="3.0",
        wind_speed_Measurement_Code="B-Beaufort",
        wind_direction="090",
        wind_direction_Measurement_Code="V-Variable",
    ),
    _row("2024-01-02T00:00:00", temperature="29.0"),  # outside the test window
)
FILE_2023 = psv(_row("2023-12-31T23:00:00", temperature="28.5"))
WINDOW = TimeWindow(
    start_utc=datetime(2024, 1, 1, 0, 0, tzinfo=UTC),
    end_utc=datetime(2024, 1, 1, 2, 0, tzinfo=UTC),
)


def make(tmp_path: Path, **kw: Any) -> GhcnhProvider:
    st = Settings(
        _env_file=None,
        cache_dir=tmp_path / "c",
        http_retries=1,
        http_backoff_s=0.0,
        allow_network=kw.pop("allow_network", True),
    )

    async def nosleep(_: float) -> None:
        return None

    return GhcnhProvider(st, clock=lambda: NOW, sleep=nosleep, **kw)


def values(series: Any, variable: str) -> list[float | None]:
    return [step.values[variable].value for step in series.steps]


@respx.mock
async def test_reports_are_observations_with_station_provenance(tmp_path: Path) -> None:
    route = respx.get(URL_2024).respond(200, text=FILE_2024)
    s = await make(tmp_path).fetch_observations(DARWIN_NTC, WINDOW, ALL)

    assert route.call_count == 1
    assert s.kind is DataKind.OBSERVATION and s.provider == "noaa-ghcnh"
    assert s.dataset == GHCNH_DATASET and s.model_name is None
    assert s.times == [
        datetime(2024, 1, 1, 0, 0, tzinfo=UTC),
        datetime(2024, 1, 1, 0, 30, tzinfo=UTC),
        datetime(2024, 1, 1, 1, 0, tzinfo=UTC),
        datetime(2024, 1, 1, 2, 0, tzinfo=UTC),
    ]
    assert s.requested_point == DARWIN_NTC
    assert (s.point.latitude_deg, s.point.longitude_deg, s.point.elevation_m) == (
        -12.4239,
        130.8925,
        30.4,
    )
    assert s.temporal_resolution_s == 1800.0
    prov = s.steps[0].values["temperature_2m"].provenance
    assert prov.kind is DataKind.OBSERVATION
    assert prov.observation_time_utc == s.times[0]
    assert prov.retrieved_at_utc == NOW
    assert prov.source_url == URL_2024
    assert "ASN00014015" in prov.notes and "Bureau of Meteorology" in prov.notes


@respx.mock
async def test_qc_failures_calm_and_nonstandard_wind_become_missing(tmp_path: Path) -> None:
    respx.get(URL_2024).respond(200, text=FILE_2024)
    s = await make(tmp_path).fetch_observations(DARWIN_NTC, WINDOW, ALL)

    # 00:30 lower-case GHCNh flag, 01:00 legacy "3"; the duplicate 99.0 never appears
    assert values(s, "temperature_2m") == [30.1, None, None, 32.0]
    assert values(s, "dew_point_2m") == [24.0, None, None, None]
    # calm keeps its 0 m/s speed but has no direction; Beaufort estimates are dropped
    assert values(s, "wind_speed_10m") == [4.1, 0.0, 5.0, None]
    assert values(s, "wind_direction_10m") == [320.0, None, None, None]
    assert values(s, "wind_gusts_10m") == [None, None, 9.3, None]
    # SYNOP total 6 oktas; METAR-only (no total) and obscured (09) are not a cover fraction
    assert values(s, "cloud_cover") == [75.0, None, None, None]
    flags = [step.values["temperature_2m"].quality for step in s.steps]
    assert flags == [QualityFlag.OK, QualityFlag.MISSING, QualityFlag.MISSING, QualityFlag.OK]


@respx.mock
async def test_calm_wind_speed_is_kept_as_zero(tmp_path: Path) -> None:
    calm = psv(
        _row(
            "2024-01-01T00:00:00",
            wind_speed="0.0",
            wind_speed_Measurement_Code="C-Calm",
            wind_direction="000",
            wind_direction_Measurement_Code="C-Calm",
        )
    )
    respx.get(URL_2024).respond(200, text=calm)
    s = await make(tmp_path).fetch_observations(
        DARWIN_NTC, WINDOW, ["wind_speed_10m", "wind_direction_10m"]
    )
    assert values(s, "wind_speed_10m") == [0.0]
    assert values(s, "wind_direction_10m") == [None]


@respx.mock
async def test_a_window_across_new_year_reads_both_files(tmp_path: Path) -> None:
    r23 = respx.get(URL_2023).respond(200, text=FILE_2023)
    r24 = respx.get(URL_2024).respond(200, text=FILE_2024)
    window = TimeWindow(
        start_utc=datetime(2023, 12, 31, 23, 0, tzinfo=UTC),
        end_utc=datetime(2024, 1, 1, 0, 0, tzinfo=UTC),
    )
    s = await make(tmp_path).fetch_observations(DARWIN_NTC, window, ["temperature_2m"])
    assert r23.call_count == r24.call_count == 1
    assert values(s, "temperature_2m") == [28.5, 30.1]
    assert s.steps[0].values["temperature_2m"].provenance.source_url == URL_2023
    assert s.steps[1].values["temperature_2m"].provenance.source_url == URL_2024


@respx.mock
async def test_second_fetch_is_served_from_the_trimmed_cache(tmp_path: Path) -> None:
    route = respx.get(URL_2024).respond(200, text=FILE_2024)
    provider = make(tmp_path)
    await provider.fetch_observations(DARWIN_NTC, WINDOW, ALL)
    again = await make(tmp_path, allow_network=False).fetch_observations(
        DARWIN_NTC, WINDOW, ALL
    )
    assert route.call_count == 1
    assert values(again, "temperature_2m") == [30.1, None, None, 32.0]
    assert "local cache" in again.steps[0].values["temperature_2m"].provenance.notes


@respx.mock
async def test_missing_station_year_is_unavailable(tmp_path: Path) -> None:
    respx.get(URL_2024).respond(404)
    with pytest.raises(ProviderUnavailableError, match="no file"):
        await make(tmp_path).fetch_observations(DARWIN_NTC, WINDOW, ALL)


@respx.mock
async def test_server_error_is_retried(tmp_path: Path) -> None:
    route = respx.get(URL_2024).mock(
        side_effect=[respx.MockResponse(503), respx.MockResponse(200, text=FILE_2024)]
    )
    s = await make(tmp_path).fetch_observations(DARWIN_NTC, WINDOW, ["temperature_2m"])
    assert route.call_count == 2
    assert len(s.steps) == 4


@respx.mock
async def test_empty_window_is_unavailable(tmp_path: Path) -> None:
    respx.get(URL_2024).respond(200, text=FILE_2024)
    window = TimeWindow(
        start_utc=datetime(2024, 6, 1, tzinfo=UTC), end_utc=datetime(2024, 6, 2, tzinfo=UTC)
    )
    with pytest.raises(ProviderUnavailableError, match="no reports"):
        await make(tmp_path).fetch_observations(DARWIN_NTC, window, ALL)


async def test_far_point_is_refused(tmp_path: Path) -> None:
    nowhere = GeoPoint(latitude_deg=-17.0, longitude_deg=128.0)  # > 100 km from any station
    with pytest.raises(CapabilityNotSupportedError, match="beyond"):
        await make(tmp_path).fetch_observations(nowhere, WINDOW, ALL)


async def test_forecasts_and_unknown_variables_are_refused(tmp_path: Path) -> None:
    provider = make(tmp_path)
    with pytest.raises(CapabilityNotSupportedError):
        await provider.fetch_forecast(DARWIN_NTC, WINDOW, ["temperature_2m"])
    with pytest.raises(CapabilityNotSupportedError):
        await provider.fetch_observations(DARWIN_NTC, WINDOW, ["ghi"])


def test_non_psv_response_is_rejected() -> None:
    with pytest.raises(ProviderUnavailableError, match="not a GHCNh PSV"):
        parse_psv("<html>maintenance</html>\n")


def test_trimmed_rows_keep_only_mapped_columns() -> None:
    rows = parse_psv(FILE_2024)
    assert "station_level_pressure" not in rows[0]
    assert "temperature_Report_Type" not in rows[0]
    assert rows[0]["temperature"] == "30.1"


@pytest.mark.parametrize(
    ("code", "rejected"),
    [
        ("", False),
        ("0", False),
        ("1", False),
        ("5", False),
        ("9", False),
        ("A", False),
        ("U", False),
        ("2", True),
        ("3", True),
        ("6", True),
        ("7", True),
        ("l", True),
        ("z", True),
    ],
)
def test_qc_codes(code: str, rejected: bool) -> None:
    assert qc_rejects(code) is rejected


@pytest.mark.parametrize(
    ("sky", "quality", "expected"),
    [
        ("00;;05", "", 0.0),
        ("08;;", "1;", 100.0),
        ("04;03;02", "", 50.0),
        ("09;;", "", None),  # obscured
        ("10;;", "", None),  # partial obscuration
        (";;01", "", None),  # METAR layer only
        ("06;;", "3;", None),  # erroneous total
        ("", "", None),
    ],
)
def test_cloud_cover_from_synop_total(sky: str, quality: str, expected: float | None) -> None:
    assert _cloud_percent(sky, quality) == expected


def test_every_route_site_has_a_station_within_range() -> None:
    from rwi.capture.sites import DEFAULT_SITES

    provider = GhcnhProvider(Settings(_env_file=None))
    for site in DEFAULT_SITES:
        station, km = provider.nearest_station(site.point)
        assert km <= provider.max_station_distance_km, (site.id, station.station_id, km)
    assert len({s.station_id for s in GHCNH_STATIONS}) == len(GHCNH_STATIONS)
