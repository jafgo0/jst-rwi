"""NOAA GHCNh (Global Historical Climatology Network - hourly) station observations.

What this adapter is, honestly (verified 2026-12-01, see docs/science/providers.md):

* GHCNh is NCEI's successor to the Integrated Surface Database (ISD/"Global Hourly"),
  which NCEI retires on 2026-07-31. One pipe-separated (PSV) file per station and year at
  ``https://www.ncei.noaa.gov/oa/global-historical-climatology-network/hourly/access/
  by-year/<YYYY>/psv/GHCNh_<STATION>_<YYYY>.psv`` (documentation: ``ghcnh_DOCUMENTATION.pdf``
  v1.1.0 and ``ghcnh-sky-cover-elements.pdf``). Updated daily, with delays; the value of
  this adapter is the *history*, so the training archive can pair observations with
  backfilled forecast runs from years before live capture began.
* The Australian rows are Bureau of Meteorology reports (SYNOP/METAR) redistributed by
  NOAA. NOAA publishes them freely and without warranty; the Bureau's own copyright still
  applies to the underlying observations, so this is internal-use truth like ``bom``.
* Times are UTC. Units: temperature / dew point degC, wind m/s, direction whole degrees.
* QC: GHCNh's own checks put a lower-case letter in ``<var>_Quality_Code`` for temperature,
  dew point and wind; legacy sources carry digit codes (2/6 suspect, 3/7 erroneous). Any of
  those drops the value (``None``); it is never repaired.
* Cloud cover comes ONLY from the SYNOP total-cover code in ``sky_condition`` (00-08 oktas).
  The METAR layer groups (``sky_cover_layer_*``) are discrete layers that overlap, so their
  sum or maximum is not the total cover - they are not mapped.
* No irradiance, no forecasts.

Kind returned: ``DataKind.OBSERVATION``. Forecasts raise `CapabilityNotSupportedError`.
"""

from __future__ import annotations

import csv
import io
import itertools
import logging
import math
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

import httpx
from pydantic import ValidationError

from rwi.config import Settings
from rwi.contracts import ProviderCapabilities, WeatherSeries, WeatherStep
from rwi.core.errors import (
    CapabilityNotSupportedError,
    ProviderError,
    ProviderRateLimitError,
    ProviderUnavailableError,
)
from rwi.core.geo import GeoPoint, geodesic_distance_m
from rwi.core.provenance import DataKind, Measured, Provenance
from rwi.core.timebase import TimeWindow, ensure_utc
from rwi.core.variables import unit_for
from rwi.providers.base import BaseProvider, classify_value

__all__ = [
    "GHCNH_DATASET",
    "GHCNH_LICENSE",
    "GHCNH_STATIONS",
    "PROVIDER_NAME",
    "GhcnhProvider",
    "GhcnhStation",
    "NoReportsError",
]

log = logging.getLogger(__name__)

PROVIDER_NAME = "noaa-ghcnh"
GHCNH_DATASET = "ghcnh-hourly"

GHCNH_LICENSE = (
    "NOAA NCEI GHCNh: published free of charge without warranty or availability guarantee "
    "(https://www.ncei.noaa.gov/products/global-historical-climatology-network-hourly, "
    "verified 2026-12-01). The Australian station reports originate from the Bureau of "
    "Meteorology ((c) Commonwealth of Australia); treat them as internal-use, like the "
    "Bureau's own feed."
)
GHCNH_ATTRIBUTION = (
    "Source: NOAA National Centers for Environmental Information, GHCNh; Australian reports "
    "from the Bureau of Meteorology."
)
DOC_URL = (
    "https://www.ncei.noaa.gov/oa/global-historical-climatology-network/hourly/doc/"
    "ghcnh_DOCUMENTATION.pdf"
)
DEFAULT_BASE_URL = (
    "https://www.ncei.noaa.gov/oa/global-historical-climatology-network/hourly/access/by-year"
)
NATIVE_STEP_S = 1800.0
# A finished year is only reprocessed occasionally; the current year grows daily.
PAST_YEAR_TTL_S = 30 * 86400.0
CURRENT_YEAR_TTL_S = 6 * 3600.0
# One station-year is a few MB; the shared 15 s timeout is sized for small JSON calls.
DEFAULT_DOWNLOAD_TIMEOUT_S = 120.0


class NoReportsError(ProviderUnavailableError):
    """The archive answered, but holds no reports for this station and window (not retried)."""


@dataclass(frozen=True)
class GhcnhStation:
    """A station id checked against the GHCNh station list (ghcnh-station-list.csv)."""

    station_id: str
    name: str
    latitude_deg: float
    longitude_deg: float
    elevation_m: float | None

    @property
    def point(self) -> GeoPoint:
        return GeoPoint(
            latitude_deg=self.latitude_deg,
            longitude_deg=self.longitude_deg,
            elevation_m=self.elevation_m,
        )


# Ids and coordinates from ghcnh-station-list.csv (read 2026-12-01). Whether each station has
# rows for a given year is only known once its file is fetched.
GHCNH_STATIONS: tuple[GhcnhStation, ...] = (
    GhcnhStation("ASN00014015", "DARWIN AIRPORT", -12.4239, 130.8925, 30.4),
    GhcnhStation("ASN00014903", "KATHERINE AVIATION MUSEUM", -14.4437, 132.2737, 108.0),
    GhcnhStation("ASN00014932", "TINDAL RAAF", -14.5230, 132.3830, 133.6),
    GhcnhStation("ASN00015135", "TENNANT CREEK AIRPORT", -19.6423, 134.1833, 375.7),
    GhcnhStation("ASN00015590", "ALICE SPRINGS AIRPORT", -23.7951, 133.8890, 546.0),
    GhcnhStation("ASI0000YCBP", "COOBER PEDY", -29.0400, 134.7208, 225.6),
    GhcnhStation("ASN00018201", "PORT AUGUSTA AERO", -32.5070, 137.7170, 14.0),
    GhcnhStation("ASN00023034", "ADELAIDE AIRPORT", -34.9524, 138.5196, 2.0),
    GhcnhStation("ASN00023090", "ADELAIDE (KENT TOWN)", -34.9211, 138.6216, 48.0),
)

# canonical -> GHCNh element
_ELEMENTS: dict[str, str] = {
    "temperature_2m": "temperature",
    "dew_point_2m": "dew_point_temperature",
    "wind_speed_10m": "wind_speed",
    "wind_direction_10m": "wind_direction",
    "wind_gusts_10m": "wind_gust",
    "cloud_cover": "sky_condition",
}
SUPPORTED_VARIABLES = frozenset(_ELEMENTS)

_META_COLUMNS = ("Station_name", "DATE", "LATITUDE", "LONGITUDE", "ELEVATION")
_SUFFIXES = ("", "_Measurement_Code", "_Quality_Code")
_KEPT_COLUMNS: tuple[str, ...] = _META_COLUMNS + tuple(
    element + suffix for element in _ELEMENTS.values() for suffix in _SUFFIXES
)
# Legacy-source digit codes meaning suspect / erroneous (documentation Table 3).
_BAD_LEGACY_QC = frozenset("2367")
# Wind measurement codes that are not an instrument mean over the standard period:
# Beaufort estimates (A, B) and 5/60/180-min averages (H, R, T).
_NONSTANDARD_WIND = frozenset("ABHRT")


def _num(text: str | None) -> float | None:
    if text is None:
        return None
    text = text.strip()
    if not text:
        return None
    try:
        value = float(text)
    except ValueError:
        return None
    return value if math.isfinite(value) else None


def _first_code(text: str | None) -> str:
    """First character of a code field ('N-Normal' and 'N' both give 'N'); '' when blank."""
    return (text or "").strip()[:1]


def qc_rejects(code: str | None) -> bool:
    """True when a quality code says the value failed QC (GHCNh letter or legacy 2/3/6/7)."""
    first = _first_code(code)
    return bool(first) and (first.islower() or first in _BAD_LEGACY_QC)


def _cloud_percent(sky_condition: str | None, quality: str | None) -> float | None:
    """Total cover from 'total;opaque;lowest' (oktas 00-08 -> %); obscured / missing -> None."""
    total = (sky_condition or "").split(";")[0].strip()
    if not total.isdigit():
        return None
    if qc_rejects((quality or "").split(";")[0]):
        return None
    oktas = int(total)
    return oktas * 12.5 if 0 <= oktas <= 8 else None


def parse_psv(text: str) -> list[dict[str, str]]:
    """Rows of a GHCNh PSV file reduced to the columns this adapter maps."""
    reader = csv.DictReader(io.StringIO(text), delimiter="|")
    header = reader.fieldnames or []
    missing = [c for c in ("DATE", "LATITUDE", "LONGITUDE") if c not in header]
    if missing:
        raise ProviderUnavailableError(
            f"{PROVIDER_NAME}: response is not a GHCNh PSV file (missing {', '.join(missing)})"
        )
    rows: list[dict[str, str]] = []
    for raw in reader:
        rows.append({c: (raw.get(c) or "").strip() for c in _KEPT_COLUMNS if c in header})
    return rows


def _parse_time(text: str) -> datetime | None:
    try:
        return datetime.fromisoformat(text).replace(tzinfo=UTC)
    except ValueError:
        return None


def _value(variable: str, row: Mapping[str, str]) -> float | None:
    """The QC-passed value of one canonical variable in a parsed row, or None."""
    element = _ELEMENTS[variable]
    quality = row.get(f"{element}_Quality_Code")
    if variable == "cloud_cover":
        return _cloud_percent(row.get(element), quality)
    if qc_rejects(quality):
        return None
    measurement = _first_code(row.get(f"{element}_Measurement_Code"))
    if variable.startswith("wind_") and measurement in _NONSTANDARD_WIND:
        return None
    if variable == "wind_direction_10m" and measurement in ("C", "V"):
        return None  # calm or variable: no direction to verify against
    return _num(row.get(element))


class GhcnhProvider(BaseProvider):
    """Historical hourly station observations from NOAA GHCNh (station-year PSV files)."""

    name = PROVIDER_NAME

    def __init__(
        self,
        settings: Settings | None = None,
        *,
        stations: Sequence[GhcnhStation] = GHCNH_STATIONS,
        max_station_distance_km: float = 100.0,
        base_url: str = DEFAULT_BASE_URL,
        download_timeout_s: float = DEFAULT_DOWNLOAD_TIMEOUT_S,
        **kwargs: Any,
    ) -> None:
        super().__init__(settings, **kwargs)
        self.stations = tuple(stations)
        self.max_station_distance_km = max_station_distance_km
        self.base_url = base_url.rstrip("/")
        self.download_timeout_s = download_timeout_s

    @property
    def capabilities(self) -> ProviderCapabilities:
        return ProviderCapabilities(
            provider=self.name,
            datasets=(GHCNH_DATASET,),
            supports_observations=True,
            supports_forecast=False,
            supports_ensemble=False,
            supports_archive=True,
            variables=SUPPORTED_VARIABLES,
            max_forecast_hours=None,
            spatial_resolution_km=None,
            update_interval_s=86400.0,
            license=GHCNH_LICENSE,
            attribution=GHCNH_ATTRIBUTION,
            documentation_url=DOC_URL,
            requires_api_key=False,
            notes=(
                "Point measurements at the nearest configured station (not interpolated), "
                "multi-year history, one file per station and year, updated daily with delays. "
                "Values failing GHCNh or legacy QC are dropped. Cloud cover only from SYNOP "
                "total cover. No irradiance, no forecasts. Meant for backfilling the "
                "verification/training archive, not for live capture."
            ),
        )

    # -- station selection ------------------------------------------------------

    def nearest_station(self, point: GeoPoint) -> tuple[GhcnhStation, float]:
        """(station, distance_km) of the closest configured station."""
        if not self.stations:
            raise CapabilityNotSupportedError(f"{self.name}: no stations configured")
        best = min(self.stations, key=lambda s: geodesic_distance_m(point, s.point))
        return best, geodesic_distance_m(point, best.point) / 1000.0

    def _station_for(
        self, point: GeoPoint, station_id: str | None
    ) -> tuple[GhcnhStation, float]:
        if station_id is not None:
            matches = [s for s in self.stations if s.station_id == station_id]
            if not matches:
                raise CapabilityNotSupportedError(
                    f"{self.name}: station {station_id} is not configured"
                )
            return matches[0], geodesic_distance_m(point, matches[0].point) / 1000.0
        station, distance_km = self.nearest_station(point)
        if distance_km > self.max_station_distance_km:
            raise CapabilityNotSupportedError(
                f"{self.name}: nearest station ({station.name}) is {distance_km:.0f} km away, "
                f"beyond the {self.max_station_distance_km:g} km limit; refusing to present it "
                "as weather at this point"
            )
        return station, distance_km

    def year_url(self, station: GhcnhStation, year: int) -> str:
        """URL of one station-year PSV file."""
        return f"{self.base_url}/{year}/psv/GHCNh_{station.station_id}_{year}.psv"

    async def _probe(self) -> None:
        station = self.stations[0]
        await self._year_rows(station, self._now().year)

    # -- protocol methods -------------------------------------------------------

    async def fetch_forecast(
        self, point: GeoPoint, window: TimeWindow, variables: Sequence[str]
    ) -> WeatherSeries:
        raise CapabilityNotSupportedError(
            f"{self.name}: GHCNh holds station observations only, no forecasts"
        )

    async def fetch_observations(
        self,
        point: GeoPoint,
        window: TimeWindow,
        variables: Sequence[str],
        *,
        station_id: str | None = None,
    ) -> WeatherSeries:
        """Measured values at the nearest station, ascending in time (``kind=OBSERVATION``).

        Every report with ``window.start <= t <= window.end`` (inclusive) from the station-year
        files the window touches. ``point`` is the *station*, ``requested_point`` the caller's.
        Raises `CapabilityNotSupportedError` beyond ``max_station_distance_km`` and
        `NoReportsError` when the window holds no reports (or a year has no file).
        """
        vars_ = self._check_variables(variables)
        station, distance_km = self._station_for(point, station_id)
        start, end = ensure_utc(window.start_utc), ensure_utc(window.end_utc)

        parsed: dict[datetime, Mapping[str, str]] = {}
        urls: list[str] = []
        retrieved: datetime | None = None
        cached_ages: list[float] = []
        for year in range(start.year, end.year + 1):
            rows, url, year_retrieved, from_cache, age_s = await self._year_rows(station, year)
            urls.append(url)
            retrieved = year_retrieved if retrieved is None else min(retrieved, year_retrieved)
            if from_cache:
                cached_ages.append(age_s)
            for raw in rows:
                t = _parse_time(raw.get("DATE", ""))
                if t is not None and start <= t <= end and t not in parsed:
                    parsed[t] = raw
        if not parsed or retrieved is None:
            raise NoReportsError(
                f"{self.name}: no reports for {station.name} ({station.station_id}) between "
                f"{start.isoformat()} and {end.isoformat()}"
            )
        selected = sorted(parsed)
        station_point = self._station_point(parsed[selected[0]], station)
        diffs = [(b - a).total_seconds() for a, b in itertools.pairwise(selected)]
        temporal_s = min(diffs) if diffs else NATIVE_STEP_S
        source_url = urls[0] if len(urls) == 1 else f"{urls[0]} (+{len(urls) - 1} more years)"
        cache_note = (
            f" Served from local cache (oldest {max(cached_ages):.0f} s)." if cached_ages else ""
        )

        steps: list[WeatherStep] = []
        for t in selected:
            row = parsed[t]
            prov = Provenance(
                provider=self.name,
                dataset=GHCNH_DATASET,
                kind=DataKind.OBSERVATION,
                retrieved_at_utc=retrieved,
                observation_time_utc=t,
                point=station_point,
                requested_point=point,
                temporal_resolution_s=temporal_s,
                processing=(
                    "none (station report as archived by NCEI; values failing GHCNh/legacy QC "
                    "dropped; cloud oktas x 12.5)"
                ),
                license=GHCNH_LICENSE,
                source_url=self.year_url(station, t.year),
                notes=(
                    f"Station measurement, not interpolated: {station.name} "
                    f"({station.station_id}), {distance_km:.1f} km from the requested point. "
                    "Bureau of Meteorology report redistributed by NOAA GHCNh." + cache_note
                ),
            )
            values: dict[str, Measured] = {}
            for v in vars_:
                value, flag = classify_value(v, _value(v, row))
                values[v] = Measured(
                    variable=v, value=value, unit=unit_for(v), provenance=prov, quality=flag
                )
            steps.append(WeatherStep(valid_time_utc=t, values=values))

        return WeatherSeries(
            point=station_point,
            requested_point=point,
            provider=self.name,
            dataset=GHCNH_DATASET,
            kind=DataKind.OBSERVATION,
            model_name=None,
            retrieved_at_utc=retrieved,
            temporal_resolution_s=temporal_s,
            license=GHCNH_LICENSE,
            source_url=source_url,
            steps=steps,
        )

    # -- fetching ---------------------------------------------------------------

    def _year_ttl_s(self, year: int) -> float:
        return PAST_YEAR_TTL_S if year < self._now().year else CURRENT_YEAR_TTL_S

    async def _year_rows(
        self, station: GhcnhStation, year: int
    ) -> tuple[list[dict[str, str]], str, datetime, bool, float]:
        """(rows, url, retrieved_at_utc, from_cache, age_s) for one station-year file."""
        url = self.year_url(station, year)
        key = {
            "provider": self.name,
            "dataset": GHCNH_DATASET,
            "station": station.station_id,
            "year": year,
        }

        async def fetch() -> dict[str, Any]:
            # Cache the reduced rows, not the multi-MB file.
            return {"request_url": url, "rows": parse_psv(await self._get_text(url))}

        fetched = await self._cached(key, self._year_ttl_s(year), fetch)
        rows = fetched.payload["rows"]
        return rows, url, fetched.retrieved_at_utc, fetched.from_cache, fetched.age_s

    async def _get_text(self, url: str) -> str:
        """GET ``url`` as text with the same retry/backoff policy as `_get_json`."""
        attempts = max(0, int(self.settings.http_retries)) + 1
        failure: ProviderError = ProviderUnavailableError(f"{self.name}: no attempt made")
        for attempt in range(attempts):
            wait_hint: float | None = None
            try:
                response = await self._http().get(url, timeout=self.download_timeout_s)
            except httpx.TimeoutException:
                failure = ProviderUnavailableError(
                    f"{self.name}: timeout after {self.download_timeout_s:g} s calling {url}"
                )
            except httpx.TransportError as exc:
                failure = ProviderUnavailableError(
                    f"{self.name}: network error calling {url}: {type(exc).__name__}"
                )
            else:
                if self._is_rate_limited(response):
                    wait_hint = self._retry_after_s(response)
                    failure = ProviderRateLimitError(
                        f"{self.name}: rate limited (HTTP {response.status_code}) by {url}"
                    )
                    if wait_hint is not None and wait_hint > self.max_retry_after_s:
                        raise failure
                elif response.status_code >= 500:
                    wait_hint = self._retry_after_s(response)
                    failure = ProviderUnavailableError(
                        f"{self.name}: HTTP {response.status_code} from {url}"
                    )
                elif response.status_code == 404:
                    raise NoReportsError(
                        f"{self.name}: no file at {url} (station has no data for that year, or "
                        "the year is not published yet)"
                    )
                elif response.status_code != 200:
                    raise ProviderUnavailableError(
                        f"{self.name}: request rejected, HTTP {response.status_code} from {url}"
                    )
                else:
                    return response.text
            if attempt < attempts - 1:
                delay = self.settings.http_backoff_s * (2**attempt)
                if wait_hint is not None:
                    delay = max(delay, min(wait_hint, self.max_retry_after_s))
                log.info(
                    "%s: attempt %d/%d failed (%s); retrying in %.2f s",
                    self.name,
                    attempt + 1,
                    attempts,
                    failure,
                    delay,
                )
                await self._sleep(delay)
        raise failure

    def _station_point(self, row: Mapping[str, str], station: GhcnhStation) -> GeoPoint:
        """Station location as published in the file (fallback: the configured table)."""
        lat, lon = _num(row.get("LATITUDE")), _num(row.get("LONGITUDE"))
        elev = _num(row.get("ELEVATION"))
        if elev is not None and elev <= -999.0:
            elev = None  # documented missing value -999.9
        try:
            return GeoPoint(
                latitude_deg=lat if lat is not None else station.latitude_deg,
                longitude_deg=lon if lon is not None else station.longitude_deg,
                elevation_m=elev if elev is not None else station.elevation_m,
            )
        except ValidationError as exc:
            raise ProviderUnavailableError(
                f"{self.name}: invalid station location: {exc}"
            ) from exc
