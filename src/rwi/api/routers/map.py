"""Gridded forecast fields for the map view (not part of the stable product surface).

``GET /api/map/grid?model=aifs|ifs`` returns one regular lat/lon grid covering
the route (bbox derived from the route waypoints, never hardcoded), with GHI,
cloud cover, 10 m wind, 2 m temperature and mean-sea-level pressure at each
valid time. ``GET /api/map/layer`` renders one variable at one valid time of
that grid server-side: a PNG raster plus isobars, H/L centres and isotherms as
GeoJSON (see ``rwi.api.map_render``).

* ``aifs`` - native ECMWF AIFS from the capture worker's GRIB cache
  (``cache_dir/aifs-capture``). The API never downloads; no file means
  ``available: false`` with the reason. Native 6-hourly valid times, no temporal
  interpolation. GHI is the preceding-hour mean reconstructed from the
  de-accumulated SSRD with the clear-sky-index method; Sun down all hour => 0.0.
* ``ifs`` - ECMWF IFS 0.25 deg through Open-Meteo (multi-location request),
  hourly, cached in memory per 6-hourly run slot. GHI is Open-Meteo's
  preceding-hour mean shortwave radiation, forced to exactly 0.0 when the Sun
  is below the horizon for the whole hour (pvlib SPA).

Every value is model output (``DataKind.FORECAST``), never an observation.
"""

import asyncio
import base64
import math
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Annotated, Any, Literal

import httpx
import numpy as np
from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, ConfigDict

from rwi.alerts.fires import fire_alerts, fires_near_route, route_bbox_margin_deg
from rwi.api import map_render
from rwi.api.deps import RouteRepository, get_route_repository
from rwi.config import Settings, get_settings
from rwi.contracts import Alert, GeoPoint, Route
from rwi.core.errors import ProviderError, ProviderUnavailableError
from rwi.core.provenance import DataKind, Provenance
from rwi.core.timebase import TimeWindow, ensure_utc, utc_now
from rwi.providers import registry
from rwi.providers.cams import AerosolSeries, CamsAerosolProvider
from rwi.providers.firms import FirmsProvider, firms_missing_config
from rwi.providers.gridded import (
    BBox,
    GriddedRun,
    bilinear_weights,
    deaccumulate,
    hourly_ghi_from_interval_means,
    wind_from_uv,
)
from rwi.solar.geometry import solar_positions
from rwi.solar.turbidity import climatology_linke_turbidity, dynamic_linke_turbidity

router = APIRouter(prefix="/api/map", tags=["map"])

SettingsDep = Annotated[Settings, Depends(get_settings)]
RepoDep = Annotated[RouteRepository, Depends(get_route_repository)]

MapModel = Literal["aifs", "ifs"]
FIELDS: tuple[str, ...] = (
    "ghi",
    "cloud_cover",
    "wind_speed_kmh",
    "wind_direction_deg",
    "temperature_c",
    "pressure_msl_hpa",
)
UNITS: dict[str, str] = {
    "ghi": "W/m2 (preceding-hour mean)",
    "cloud_cover": "%",
    "wind_speed_kmh": "km/h",
    "wind_direction_deg": "deg (blowing from, clockwise from north)",
    "temperature_c": "degC",
    "pressure_msl_hpa": "hPa (mean sea level)",
}
#: Margin around the route, degrees.
_MARGIN_DEG = 1.0
_IFS_MODEL = "ecmwf_ifs025"
_IFS_HOURS = 72
_IFS_VARS = (
    "shortwave_radiation",
    "cloud_cover",
    "wind_speed_10m",
    "wind_direction_10m",
    "temperature_2m",
    "pressure_msl",
)
_AIFS_SUBDIR = "aifs-capture"


class GridProvenance(BaseModel):
    """Where every number in a `MapGrid` came from."""

    model_config = ConfigDict(frozen=True, protected_namespaces=())

    provider: str
    dataset: str
    model_name: str
    model_version: str | None
    kind: DataKind
    init_time_utc: datetime | None
    retrieved_at_utc: datetime
    grid_step_deg: float
    temporal_step_h: float
    license: str | None
    source_url: str | None
    notes: list[str]


class MapGrid(BaseModel):
    """Regular grid of forecast fields; ``fields[name][t][i_lat][j_lon]``, null = missing."""

    model_config = ConfigDict(frozen=True, protected_namespaces=())

    available: bool
    model: MapModel
    message: str | None = None
    lats: list[float] = []
    lons: list[float] = []
    valid_times_utc: list[datetime] = []
    fields: dict[str, list[list[list[float | None]]]] = {}
    units: dict[str, str] = UNITS
    provenance: GridProvenance | None = None


# --------------------------------------------------------------------------- grid


def route_bbox(repo: RouteRepository, route_id: str | None) -> BBox:
    """Bbox of the route waypoints (all routes when ``route_id`` is None) plus a margin."""
    routes = [repo.get(route_id)] if route_id else list(repo.all().values())
    points = [w.point for r in routes for w in r.waypoints]
    if not points:
        raise ProviderUnavailableError("no route waypoints to derive the map area from")
    return BBox.around(points, margin_deg=_MARGIN_DEG)


def grid_axes(bbox: BBox, step_deg: float) -> tuple[list[float], list[float]]:
    """Node latitudes/longitudes on multiples of ``step_deg`` inside ``bbox`` (snapped inward)."""

    def axis(lo: float, hi: float) -> list[float]:
        a = math.ceil(lo / step_deg - 1e-9)
        b = math.floor(hi / step_deg + 1e-9)
        return [round(k * step_deg, 6) for k in range(a, b + 1)]

    return axis(bbox.south, bbox.north), axis(bbox.west, bbox.east)


def _clean(a: np.ndarray, ndigits: int = 1) -> list[Any]:
    """Nested lists with NaN -> None, rounded."""
    out: list[Any] = np.where(np.isfinite(a), np.round(a, ndigits), np.nan).tolist()

    def fix(x: Any) -> Any:
        if isinstance(x, list):
            return [fix(v) for v in x]
        return None if isinstance(x, float) and math.isnan(x) else x

    return [fix(v) for v in out]


def _empty(model: MapModel, message: str) -> MapGrid:
    return MapGrid(available=False, model=model, message=message)


# --------------------------------------------------------------------------- AIFS

_aifs_cache: dict[tuple[str, float, float, tuple[float, ...]], MapGrid] = {}


def newest_aifs_grib(cache_dir: Path) -> Path | None:
    """Newest complete AIFS GRIB written by the capture worker, if any."""
    files = sorted((cache_dir / _AIFS_SUBDIR).glob("aifs_*.grib2"))
    return files[-1] if files else None


def _decode_aifs(path: Path, bbox: BBox) -> GriddedRun:
    from rwi.providers.ecmwf_aifs import run_from_grib

    retrieved = datetime.fromtimestamp(path.stat().st_mtime, tz=UTC)
    return run_from_grib([path], bbox, retrieved_at_utc=retrieved)


def aifs_grid(run: GriddedRun, lats: list[float], lons: list[float], step: float) -> MapGrid:
    """Sample an AIFS run at the map nodes (native valid times, GHI via clear-sky index)."""
    nt, ny, nx = len(run.valid_times_utc), len(lats), len(lons)
    out = {f: np.full((nt, ny, nx), np.nan) for f in FIELDS}
    src_lat = np.asarray(run.latitudes, dtype=float)
    src_lon = np.asarray(run.longitudes, dtype=float)
    lat_order = np.argsort(src_lat)
    s_lat = src_lat[lat_order]
    fields = {k: np.asarray(v, dtype=float)[:, lat_order, :] for k, v in run.fields.items()}
    times = list(run.valid_times_utc)
    starts = [run.init_time_utc, *times[:-1]]
    secs = np.array([(e - s).total_seconds() for s, e in zip(starts, times, strict=True)])

    def sample(name: str, w: tuple[tuple[int, int, float], tuple[int, int, float]]) -> np.ndarray:
        (i0, i1, wy), (j0, j1, wx) = w
        a = fields[name]
        top = a[:, i0, j0] * (1 - wx) + a[:, i0, j1] * wx
        bot = a[:, i1, j0] * (1 - wx) + a[:, i1, j1] * wx
        return np.asarray(top * (1 - wy) + bot * wy, dtype=float)

    for i, la in enumerate(lats):
        for j, lo in enumerate(lons):
            try:
                w = bilinear_weights(s_lat, src_lon, la, lo)
            except ValueError:
                continue
            if "cloud_cover" in fields:
                out["cloud_cover"][:, i, j] = np.clip(sample("cloud_cover", w), 0.0, 100.0)
            if "temperature_2m" in fields:
                out["temperature_c"][:, i, j] = sample("temperature_2m", w)
            if "pressure_msl" in fields:
                out["pressure_msl_hpa"][:, i, j] = sample("pressure_msl", w) / 100.0
            if "wind_u_10m" in fields and "wind_v_10m" in fields:
                spd, dirn = wind_from_uv(sample("wind_u_10m", w), sample("wind_v_10m", w))
                out["wind_speed_kmh"][:, i, j] = spd * 3.6
                out["wind_direction_deg"][:, i, j] = dirn
            if "ssrd_accum" in fields:
                with np.errstate(invalid="ignore", divide="ignore"):
                    means = deaccumulate(sample("ssrd_accum", w), times, run.init_time_utc) / secs
                point = GeoPoint(latitude_deg=la, longitude_deg=lo)
                hours, ghi = hourly_ghi_from_interval_means(point, times, run.init_time_utc, means)
                by_hour = dict(zip(hours, ghi, strict=True))
                out["ghi"][:, i, j] = [by_hour.get(t, np.nan) for t in times]
    notes = [
        "native AIFS 6-hourly valid times; nothing is interpolated in time",
        "fields bilinearly interpolated from the 0.25 deg grid to the map nodes",
        "GHI = preceding-hour mean reconstructed from de-accumulated SSRD "
        "(clear-sky-index method); exactly 0 when the Sun is down all hour",
        "read from the capture worker's GRIB cache; the API itself never downloads",
    ]
    if "ssrd_accum" not in fields:
        notes.append("SSRD missing from the GRIB file: GHI unavailable")
    return MapGrid(
        available=True,
        model="aifs",
        lats=lats,
        lons=lons,
        valid_times_utc=times,
        fields={f: _clean(out[f], 0 if f == "wind_direction_deg" else 1) for f in FIELDS},
        provenance=GridProvenance(
            provider=run.provider,
            dataset=run.dataset,
            model_name=run.model_name,
            model_version=run.model_version,
            kind=DataKind.FORECAST,
            init_time_utc=run.init_time_utc,
            retrieved_at_utc=run.retrieved_at_utc,
            grid_step_deg=step,
            temporal_step_h=6.0,
            license=run.license,
            source_url=run.source_url,
            notes=notes,
        ),
    )


async def _aifs(settings: Settings, bbox: BBox, step: float) -> MapGrid:
    path = newest_aifs_grib(Path(settings.cache_dir))
    if path is None:
        return _empty(
            "aifs",
            "no AIFS GRIB in the capture cache yet - the capture worker with "
            "RWI_CAPTURE_AIFS=true writes one every 6-hourly run",
        )
    key = (path.name, path.stat().st_mtime, step, (bbox.south, bbox.north, bbox.west, bbox.east))
    if key in _aifs_cache:
        return _aifs_cache[key]
    lats, lons = grid_axes(bbox, step)
    try:
        run = await asyncio.to_thread(_decode_aifs, path, bbox)
        grid = await asyncio.to_thread(aifs_grid, run, lats, lons, step)
    except ProviderUnavailableError as exc:
        return _empty("aifs", str(exc))
    _aifs_cache.clear()
    _aifs_cache[key] = grid
    return grid


# --------------------------------------------------------------------------- IFS

_ifs_cache: dict[tuple[datetime, float, tuple[float, ...]], MapGrid] = {}


def _run_slot(now: datetime) -> datetime:
    """Start of the current 6-hourly slot; the IFS cache is refreshed once per slot."""
    t = ensure_utc(now)
    return t.replace(hour=t.hour - t.hour % 6, minute=0, second=0, microsecond=0)


def sun_down_all_hour(point: GeoPoint, hour_ends: list[datetime]) -> np.ndarray:
    """True where the apparent Sun is below the horizon at the start, middle and end of the hour."""
    probes = [e - timedelta(minutes=m) for e in hour_ends for m in (60, 30, 0)]
    elev = np.array([p.apparent_elevation_deg for p in solar_positions(point, probes)])
    return np.asarray((elev.reshape(len(hour_ends), 3) <= 0.0).all(axis=1), dtype=bool)


def ifs_grid(
    payload: list[dict[str, Any]],
    lats: list[float],
    lons: list[float],
    step: float,
    *,
    retrieved_at_utc: datetime,
    init_time_utc: datetime | None,
    source_url: str,
) -> MapGrid:
    """Build the map grid from an Open-Meteo multi-location response (row-major nodes)."""
    ny, nx = len(lats), len(lons)
    if len(payload) != ny * nx:
        raise ProviderUnavailableError(
            f"open-meteo returned {len(payload)} locations for {ny * nx} requested"
        )
    times = [
        datetime.fromisoformat(t).replace(tzinfo=UTC)
        for t in payload[0].get("hourly", {}).get("time", [])
    ]
    nt = len(times)
    names = {
        "ghi": "shortwave_radiation",
        "cloud_cover": "cloud_cover",
        "wind_speed_kmh": "wind_speed_10m",
        "wind_direction_deg": "wind_direction_10m",
        "temperature_c": "temperature_2m",
        "pressure_msl_hpa": "pressure_msl",
    }
    out = {f: np.full((nt, ny, nx), np.nan) for f in FIELDS}
    for k, loc in enumerate(payload):
        i, j = divmod(k, nx)
        hourly = loc.get("hourly", {})
        for f, src in names.items():
            vals = hourly.get(src) or []
            arr = np.array([np.nan if v is None else float(v) for v in vals[:nt]], dtype=float)
            out[f][: arr.size, i, j] = arr
        night = sun_down_all_hour(GeoPoint(latitude_deg=lats[i], longitude_deg=lons[j]), times)
        out["ghi"][night, i, j] = 0.0
    return MapGrid(
        available=True,
        model="ifs",
        lats=lats,
        lons=lons,
        valid_times_utc=times,
        fields={f: _clean(out[f], 0 if f == "wind_direction_deg" else 1) for f in FIELDS},
        provenance=GridProvenance(
            provider="open-meteo",
            dataset="forecast",
            model_name=_IFS_MODEL,
            model_version=None,
            kind=DataKind.FORECAST,
            init_time_utc=init_time_utc,
            retrieved_at_utc=retrieved_at_utc,
            grid_step_deg=step,
            temporal_step_h=1.0,
            license="CC-BY-4.0 (Open-Meteo; ECMWF data)",
            source_url=source_url,
            notes=[
                "Open-Meteo values at the map nodes (provider-side interpolation from 0.25 deg)",
                "GHI = Open-Meteo shortwave_radiation, preceding-hour mean; forced to exactly "
                "0 when the Sun is below the horizon all hour (pvlib SPA)",
                "init_time_utc from the Open-Meteo Metadata API when it can be asserted",
            ],
        ),
    )


async def _ifs_init_time(client: httpx.AsyncClient, settings: Settings) -> datetime | None:
    """Latest published IFS run from the Open-Meteo Metadata API, or None if unsure."""
    from urllib.parse import urlsplit

    parts = urlsplit(settings.openmeteo_base_url)
    url = f"{parts.scheme}://{parts.netloc}/data/{_IFS_MODEL}/static/meta.json"
    try:
        r = await client.get(url)
        r.raise_for_status()
        meta = r.json()
        init = datetime.fromtimestamp(float(meta["last_run_initialisation_time"]), tz=UTC)
        avail = datetime.fromtimestamp(float(meta["last_run_availability_time"]), tz=UTC)
    except (httpx.HTTPError, KeyError, TypeError, ValueError):
        return None
    # same 10-minute safety margin as rwi.providers.openmeteo
    return init if (utc_now() - avail).total_seconds() >= 600 else None


async def _ifs(settings: Settings, bbox: BBox, step: float) -> MapGrid:
    slot = _run_slot(utc_now())
    key = (slot, step, (bbox.south, bbox.north, bbox.west, bbox.east))
    if key in _ifs_cache:
        return _ifs_cache[key]
    if not settings.allow_network:
        return _empty("ifs", "network access is disabled (RWI_ALLOW_NETWORK=false)")
    lats, lons = grid_axes(bbox, step)
    nodes = [(la, lo) for la in lats for lo in lons]
    url = settings.openmeteo_base_url.rstrip("/") + "/forecast"
    params: dict[str, Any] = {
        "latitude": ",".join(f"{la:g}" for la, _ in nodes),
        "longitude": ",".join(f"{lo:g}" for _, lo in nodes),
        "models": _IFS_MODEL,
        "hourly": ",".join(_IFS_VARS),
        "forecast_hours": _IFS_HOURS,
        "timezone": "GMT",
        "wind_speed_unit": "kmh",
    }
    host = url.split("//", 1)[-1]
    if settings.openmeteo_api_key and host.startswith("customer-"):
        params["apikey"] = settings.openmeteo_api_key
    try:
        async with httpx.AsyncClient(timeout=max(settings.http_timeout_s, 30.0)) as client:
            r = await client.get(url, params=params)
            r.raise_for_status()
            payload = r.json()
            init = await _ifs_init_time(client, settings)
    except (httpx.HTTPError, ValueError) as exc:
        return _empty("ifs", f"open-meteo request failed: {exc}")
    if isinstance(payload, dict):
        payload = [payload]
    try:
        grid = await asyncio.to_thread(
            ifs_grid,
            payload,
            lats,
            lons,
            step,
            retrieved_at_utc=utc_now(),
            init_time_utc=init,
            source_url=url,
        )
    except ProviderUnavailableError as exc:
        return _empty("ifs", str(exc))
    _ifs_cache.clear()
    _ifs_cache[key] = grid
    return grid


# --------------------------------------------------------------------------- route


@router.get("/grid", response_model=MapGrid)
async def read_grid(
    settings: SettingsDep,
    repo: RepoDep,
    model: Annotated[MapModel, Query()] = "aifs",
    route_id: Annotated[str | None, Query()] = None,
    step_deg: Annotated[float, Query(ge=0.5, le=2.0)] = 1.0,
) -> MapGrid:
    """Forecast grid over the route for the map (FORECAST provenance; never an observation)."""
    try:
        bbox = route_bbox(repo, route_id)
    except ProviderUnavailableError as exc:
        return _empty(model, str(exc))
    if model == "aifs":
        return await _aifs(settings, bbox, step_deg)
    return await _ifs(settings, bbox, step_deg)


# --------------------------------------------------------------------------- layer

MapVariable = Literal["cloud", "ghi", "wind", "temperature"]

#: Display style per layer: grid field, legend unit, range and ramp (None = white cloud alpha).
_STYLES: dict[str, tuple[str, str, float, float, tuple[str, ...] | None]] = {
    "ghi": (
        "ghi",
        "W/m2",
        0.0,
        1000.0,
        ("#1A1030", "#3B1C5A", "#7A2E6E", "#C2475A", "#EA7A3B", "#F5B841", "#FBE58F"),
    ),
    "wind": (
        "wind_speed_kmh",
        "km/h",
        0.0,
        50.0,
        ("#2B4A8C", "#2F7FB8", "#3BA99C", "#7BC86C", "#E8D25A", "#F08A3C", "#D8433A"),
    ),
    "temperature": (
        "temperature_c",
        "degC",
        5.0,
        40.0,
        ("#3A64B0", "#5AA6D6", "#9AD3C8", "#F2E4A0", "#F2A65A", "#D9553F", "#9E2B3E"),
    ),
    "cloud": ("cloud_cover", "%", 0.0, 100.0, None),
}
_UPSAMPLE = 4
_SMOOTH_SIGMA_PX = 1.5
_ISOBAR_STEP_HPA = 2.0
_ISOTHERM_STEP_C = 5.0
_IMAGE_WIDTH_PX = 512
_LAYER_CACHE_MAX = 256


class LayerLegend(BaseModel):
    """Colour scale of a rendered layer (stops evenly spaced from ``vmin`` to ``vmax``)."""

    model_config = ConfigDict(frozen=True)

    unit: str
    vmin: float
    vmax: float
    colours: list[str]
    alpha: str | None = None


class MapLayer(BaseModel):
    """One variable at one valid time, rendered for the map (display product of a `MapGrid`)."""

    model_config = ConfigDict(frozen=True, protected_namespaces=())

    available: bool
    model: MapModel
    variable: MapVariable
    message: str | None = None
    valid_time_utc: datetime | None = None
    valid_times_utc: list[datetime] = []
    image_url: str | None = None
    #: Image corners [lon, lat]: top-left, top-right, bottom-right, bottom-left.
    coordinates: list[list[float]] = []
    legend: LayerLegend | None = None
    isobars: dict[str, Any] = {"type": "FeatureCollection", "features": []}
    pressure_centres: dict[str, Any] = {"type": "FeatureCollection", "features": []}
    isotherms: dict[str, Any] = {"type": "FeatureCollection", "features": []}
    provenance: GridProvenance | None = None


def _fc(features: list[dict[str, Any]]) -> dict[str, Any]:
    return {"type": "FeatureCollection", "features": features}


def _levels(z: np.ndarray, step: float) -> list[float]:
    finite = z[np.isfinite(z)]
    if finite.size == 0:
        return []
    lo, hi = math.ceil(finite.min() / step) * step, math.floor(finite.max() / step) * step
    return [lo + k * step for k in range(round((hi - lo) / step) + 1)]


def _isolines(
    field: np.ndarray, lats: list[float], lons: list[float], step: float, unit: str
) -> tuple[list[dict[str, Any]], np.ndarray, list[float], list[float]]:
    """Display-smoothed iso-lines every ``step``; also returns the smoothed field and axes."""
    z = map_render.gaussian_smooth(map_render.upsample(field, _UPSAMPLE), _SMOOTH_SIGMA_PX)
    up_lats = np.linspace(lats[0], lats[-1], z.shape[0]).tolist()
    up_lons = np.linspace(lons[0], lons[-1], z.shape[1]).tolist()
    feats = [
        {
            "type": "Feature",
            "geometry": {"type": "LineString", "coordinates": line},
            "properties": {"level": round(level, 1), "unit": unit},
        }
        for level in _levels(z, step)
        for line in map_render.contour_lines(z, level, up_lats, up_lons)
    ]
    return feats, z, up_lats, up_lons


def build_layer(grid: MapGrid, variable: MapVariable, t: int) -> MapLayer:
    """Render ``variable`` at ``grid.valid_times_utc[t]``; FORECAST provenance + display notes."""
    field_name, unit, vmin, vmax, colours = _STYLES[variable]
    lats, lons = grid.lats, grid.lons

    def arr(name: str) -> np.ndarray:
        rows = grid.fields.get(name, [])
        if t >= len(rows):
            return np.full((len(lats), len(lons)), np.nan)
        return np.array([[np.nan if v is None else v for v in r] for r in rows[t]], dtype=float)

    notes = list(grid.provenance.notes) if grid.provenance else []
    notes += [
        "raster: bilinear resample of the grid to rows equally spaced in Web-Mercator y "
        "(display only)",
        f"contours: bilinear x{_UPSAMPLE} refinement and gaussian smoothing "
        f"(sigma {_SMOOTH_SIGMA_PX} px) for display; a line marks its level, not a reading",
        "H/L: strict local extremum of the smoothed MSL pressure within two grid steps; "
        "no magnitude threshold",
    ]
    message: str | None = None

    pressure = arr("pressure_msl_hpa")
    isobars: list[dict[str, Any]] = []
    centres: list[dict[str, Any]] = []
    if np.isfinite(pressure).any() and len(lats) > 1 and len(lons) > 1:
        isobars, zp, up_lats, up_lons = _isolines(pressure, lats, lons, _ISOBAR_STEP_HPA, "hPa")
        centres = [
            {
                "type": "Feature",
                "geometry": {
                    "type": "Point",
                    "coordinates": [round(c["lon"], 3), round(c["lat"], 3)],
                },
                "properties": {"kind": c["kind"], "value": round(c["value"], 1), "unit": "hPa"},
            }
            for c in map_render.pressure_centres(zp, up_lats, up_lons, radius=2 * _UPSAMPLE)
        ]
    else:
        notes.append("MSL pressure missing at this valid time: no isobars")

    isotherms: list[dict[str, Any]] = []
    values = arr(field_name)
    if variable == "temperature" and np.isfinite(values).any() and len(lats) > 1:
        isotherms = _isolines(values, lats, lons, _ISOTHERM_STEP_C, "degC")[0]

    image_url: str | None = None
    if np.isfinite(values).any() and len(lats) > 1 and len(lons) > 1:
        w, h = map_render.mercator_size(lats, lons, _IMAGE_WIDTH_PX)
        img = map_render.resample_mercator(values, lats, lons, w, h)
        rgba = (
            map_render.white_alpha_rgba(img)
            if colours is None
            else map_render.ramp_rgba(img, colours, vmin, vmax)
        )
        png = base64.b64encode(map_render.encode_png(rgba)).decode("ascii")
        image_url = f"data:image/png;base64,{png}"
    else:
        message = f"{field_name} missing at this valid time"

    legend = LayerLegend(
        unit=unit,
        vmin=vmin,
        vmax=vmax,
        colours=list(colours) if colours else ["#FFFFFF"],
        alpha="(cover/100)^1.2 * 0.92" if colours is None else None,
    )
    return MapLayer(
        available=image_url is not None,
        model=grid.model,
        variable=variable,
        message=message,
        valid_time_utc=grid.valid_times_utc[t],
        valid_times_utc=grid.valid_times_utc,
        image_url=image_url,
        coordinates=[
            [lons[0], lats[-1]],
            [lons[-1], lats[-1]],
            [lons[-1], lats[0]],
            [lons[0], lats[0]],
        ],
        legend=legend,
        isobars=_fc(isobars),
        pressure_centres=_fc(centres),
        isotherms=_fc(isotherms),
        provenance=grid.provenance.model_copy(update={"notes": notes}) if grid.provenance else None,
    )


_layer_cache: dict[tuple[Any, ...], MapLayer] = {}


@router.get("/layer", response_model=MapLayer)
async def read_layer(
    settings: SettingsDep,
    repo: RepoDep,
    model: Annotated[MapModel, Query()] = "aifs",
    variable: Annotated[MapVariable, Query()] = "cloud",
    valid_time: Annotated[datetime | None, Query()] = None,
    route_id: Annotated[str | None, Query()] = None,
    step_deg: Annotated[float, Query(ge=0.5, le=2.0)] = 1.0,
) -> MapLayer:
    """One map layer as PNG + GeoJSON isolines, cached per model run and valid time (FORECAST)."""
    grid = await read_grid(settings, repo, model, route_id, step_deg)
    if not grid.available or not grid.valid_times_utc:
        return MapLayer(
            available=False,
            model=model,
            variable=variable,
            message=grid.message or "the grid has no valid times",
        )
    times = grid.valid_times_utc
    if valid_time is None:
        now = utc_now()
        t = min(range(len(times)), key=lambda k: abs((times[k] - now).total_seconds()))
    else:
        want = ensure_utc(valid_time)
        if want not in times:
            raise HTTPException(422, f"valid_time {want.isoformat()} is not a grid valid time")
        t = times.index(want)
    prov = grid.provenance
    key = (
        model,
        prov.init_time_utc if prov else None,
        prov.retrieved_at_utc if prov else None,
        times[t],
        variable,
        route_id,
        step_deg,
    )
    if key in _layer_cache:
        return _layer_cache[key]
    layer = await asyncio.to_thread(build_layer, grid, variable, t)
    while len(_layer_cache) >= _LAYER_CACHE_MAX:
        _layer_cache.pop(next(iter(_layer_cache)))
    _layer_cache[key] = layer
    return layer


# --------------------------------------------------------------------------- fires


class FireMap(BaseModel):
    """FIRMS hotspots near the route as GeoJSON, plus the fire alerts (OBSERVATION, unvalidated)."""

    model_config = ConfigDict(frozen=True)

    type: Literal["FeatureCollection"] = "FeatureCollection"
    configured: bool
    missing_settings: list[str] = []
    alerts_configured: bool = False
    available: bool = False
    message: str | None = None
    route_id: str | None = None
    buffer_km: float | None = None
    features: list[dict[str, Any]] = []
    alerts: list[Alert] = []
    units: dict[str, str] = {
        "along_km": "km",
        "offset_km": "km",
        "frp_mw": "MW",
        "brightness_k": "K",
    }
    provenance: Provenance | None = None


def _one_route(repo: RouteRepository, route_id: str | None) -> Route:
    if route_id:
        return repo.get(route_id)
    routes = list(repo.all().values())
    if len(routes) != 1:
        raise HTTPException(422, f"route_id is required: {len(routes)} routes are loaded")
    return routes[0]


@router.get("/fires", response_model=FireMap)
async def read_fires(
    settings: SettingsDep,
    repo: RepoDep,
    route_id: Annotated[str | None, Query()] = None,
) -> FireMap:
    """NASA FIRMS hotspots within the configured buffer of the route; never a fire perimeter."""
    route = _one_route(repo, route_id)
    missing = firms_missing_config(settings)
    if missing:
        return FireMap(
            configured=False,
            missing_settings=missing,
            route_id=route.id,
            message="NASA FIRMS is not configured; no request was made",
        )
    buffer_km = float(settings.firms_route_buffer_km or 0.0)
    margin = route_bbox_margin_deg(route, buffer_km)
    bbox = BBox.around([w.point for w in route.waypoints], margin_deg=margin)
    provider = FirmsProvider(settings)
    try:
        hotspots = await provider.fetch_hotspots(bbox)
    except (ProviderError, ValueError) as exc:
        return FireMap(configured=True, route_id=route.id, buffer_km=buffer_km, message=str(exc))
    finally:
        await provider.aclose()
    fires = fires_near_route(route, hotspots.hotspots, buffer_km)
    now = utc_now()
    alerts = fire_alerts(
        fires,
        radius_km=settings.fire_alert_radius_km,
        min_confidence=settings.fire_alert_min_confidence,
        min_frp_mw=settings.fire_alert_min_frp_mw,
        now=now,
    )
    features = [
        {
            "type": "Feature",
            "geometry": {
                "type": "Point",
                "coordinates": [f.hotspot.point.longitude_deg, f.hotspot.point.latitude_deg],
            },
            "properties": {
                "along_km": round(f.distance_along_m / 1000.0, 2),
                "offset_km": round(f.offset_m / 1000.0, 2),
                "frp_mw": f.hotspot.frp_mw,
                "brightness_k": f.hotspot.brightness_k,
                "confidence": f.hotspot.confidence,
                "acquired_utc": f.hotspot.acquired_utc.isoformat(),
                "satellite": f.hotspot.satellite,
                "instrument": f.hotspot.instrument,
                "daynight": f.hotspot.daynight,
                "quality": f.hotspot.quality.value,
            },
        }
        for f in fires
    ]
    return FireMap(
        configured=True,
        alerts_configured=None
        not in (
            settings.fire_alert_radius_km,
            settings.fire_alert_min_confidence,
            settings.fire_alert_min_frp_mw,
        ),
        available=True,
        route_id=route.id,
        buffer_km=buffer_km,
        features=features,
        alerts=alerts,
        provenance=hotspots.provenance,
    )


# --------------------------------------------------------------------------- aerosol


class AerosolMap(BaseModel):
    """CAMS aerosol at a point and the Linke turbidity derived from it, hour by hour."""

    model_config = ConfigDict(frozen=True)

    available: bool
    message: str | None = None
    aerosol: AerosolSeries | None = None
    linke_turbidity: list[float] = []
    """TL(AM2) per aerosol step: kasten96_lt where ``linke_turbidity_dynamic``, else SoDa."""
    linke_turbidity_dynamic: list[bool] = []
    linke_turbidity_note: str | None = None
    met_provenance: Provenance | None = None
    """Provenance of the 2 m temperature and humidity used for precipitable water."""


_MET_VARS = ("temperature_2m", "relative_humidity_2m")


@router.get("/aerosol", response_model=AerosolMap)
async def read_aerosol(
    settings: SettingsDep,
    lat: Annotated[float, Query(ge=-90.0, le=90.0)],
    lon: Annotated[float, Query(ge=-180.0, le=180.0)],
    hours: Annotated[int, Query(ge=1, le=120)] = 24,
) -> AerosolMap:
    """CAMS AOD550/dust (FORECAST) and TL per hour: dynamic when configured, else climatology."""
    point = GeoPoint(latitude_deg=lat, longitude_deg=lon)
    start = utc_now()
    end = start + timedelta(hours=hours)
    cams = CamsAerosolProvider(settings)
    try:
        series = await cams.fetch_aerosol(point, start, end)
    except ProviderError as exc:
        return AerosolMap(available=False, message=str(exc))
    finally:
        await cams.aclose()
    times = [s.valid_time_utc for s in series.steps]
    alpha = settings.aod_angstrom_exponent
    if not times:
        return AerosolMap(available=True, aerosol=series, message="CAMS returned no hours")
    if alpha is None:
        tl, note = climatology_linke_turbidity(point, times)
        return AerosolMap(
            available=True,
            aerosol=series,
            linke_turbidity=[float(v) for v in tl],
            linke_turbidity_dynamic=[False] * len(times),
            linke_turbidity_note=(
                f"{note}; dynamic turbidity not configured (set RWI_AOD_ANGSTROM_EXPONENT)"
            ),
        )
    providers = registry.available_providers(settings)
    try:
        met = await providers["open-meteo"].fetch_forecast(
            point, TimeWindow(start_utc=times[0], end_utc=times[-1]), list(_MET_VARS)
        )
    except (ProviderError, KeyError) as exc:
        tl, note = climatology_linke_turbidity(point, times)
        return AerosolMap(
            available=True,
            aerosol=series,
            linke_turbidity=[float(v) for v in tl],
            linke_turbidity_dynamic=[False] * len(times),
            linke_turbidity_note=f"{note}; T/RH unavailable ({type(exc).__name__}: {exc})",
        )
    finally:
        await registry.close_providers(providers)
    by_time = {ensure_utc(s.valid_time_utc): s for s in met.steps}

    def met_at(t: datetime, var: str) -> float | None:
        step = by_time.get(ensure_utc(t))
        return step.value(var) if step is not None else None

    est = dynamic_linke_turbidity(
        point,
        times,
        aod550=[s.aod550 for s in series.steps],
        temperature_c=[met_at(t, "temperature_2m") for t in times],
        relative_humidity_pct=[met_at(t, "relative_humidity_2m") for t in times],
        angstrom_exponent=alpha,
    )
    return AerosolMap(
        available=True,
        aerosol=series,
        linke_turbidity=[float(v) for v in est.values],
        linke_turbidity_dynamic=[bool(v) for v in est.dynamic],
        linke_turbidity_note=est.note,
        met_provenance=met.base_provenance(),
    )
