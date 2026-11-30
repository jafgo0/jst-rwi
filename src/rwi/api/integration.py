"""Glue between the weather, solar and energy modules.

This is where a provider's forecast becomes the input of a physical model, and
it is the one place allowed to make that translation. Two rules govern it:

  * a forecast stays a forecast - the irradiance handed to the PV model keeps
    ``DataKind.FORECAST`` and the provider's provenance, so nothing downstream
    can mistake it for a measurement or for a clear-sky bound;
  * geometry wins over the provider - if the Sun is below the horizon at the
    active position, irradiance is zero no matter what a grid-interpolated
    forecast says.
"""

from __future__ import annotations

import asyncio
from collections.abc import Sequence
from datetime import datetime, timedelta
from typing import Any

from rwi.api.array_config import get_active_array
from rwi.api.capability import require_attr
from rwi.contracts import IrradianceComponents, SolarPosition, WeatherSeries
from rwi.core.geo import GeoPoint
from rwi.core.provenance import DataKind, Provenance
from rwi.core.timebase import utc_now
from rwi.core.wind import relative_wind

IRRADIANCE_VARIABLES = ("ghi", "dni", "dhi")
ENERGY_VARIABLES = (
    "ghi",
    "dni",
    "dhi",
    "temperature_2m",
    "wind_speed_10m",
    "wind_direction_10m",
    "cloud_cover",
)


def solar_positions_for(point: GeoPoint, times: list[datetime]) -> list[SolarPosition]:
    solar_positions: Any = require_attr(
        "rwi.solar.geometry", "solar_positions", capability="solar geometry"
    )
    return list(solar_positions(point, times))


def irradiance_from_series(
    series: WeatherSeries,
    solar: list[SolarPosition],
    *,
    point: GeoPoint,
) -> list[IrradianceComponents | None]:
    """Turn a provider series into irradiance components, one per solar position.

    Returns ``None`` for a step where the provider gave no usable irradiance, so
    the caller can skip it rather than model a fabricated zero.
    """
    decompose: Any | None
    try:
        decompose = require_attr(
            "rwi.solar.decomposition", "decompose_ghi", capability="irradiance decomposition"
        )
    except Exception:
        decompose = None

    out: list[IrradianceComponents | None] = []
    for position in solar:
        step = series.nearest_step(position.time_utc, tolerance_s=1800.0)
        if step is None:
            out.append(None)
            continue
        ghi = step.value("ghi")
        dni = step.value("dni")
        dhi = step.value("dhi")
        if ghi is None:
            out.append(None)
            continue

        source = step.get("ghi")
        base = source.provenance if source is not None else series.base_provenance()
        night = position.apparent_elevation_deg <= 0.0

        if night:
            ghi = dni = dhi = 0.0
        elif (dni is None or dhi is None) and decompose is not None:
            decomposed = decompose(ghi, position, provenance=base)
            dni = decomposed.dni_w_m2 if dni is None else dni
            dhi = decomposed.dhi_w_m2 if dhi is None else dhi
        if dni is None or dhi is None:
            out.append(None)
            continue

        provenance = Provenance(
            provider=base.provider,
            dataset=base.dataset,
            kind=base.kind,
            retrieved_at_utc=base.retrieved_at_utc,
            valid_time_utc=position.time_utc if base.kind is DataKind.FORECAST else None,
            observation_time_utc=(
                position.time_utc if base.kind is DataKind.OBSERVATION else None
            ),
            model_name=base.model_name,
            model_version=base.model_version,
            model_init_time_utc=base.model_init_time_utc,
            point=series.point,
            requested_point=point,
            spatial_resolution_km=base.spatial_resolution_km,
            temporal_resolution_s=base.temporal_resolution_s,
            processing="provider_irradiance"
            + ("+night_clipped" if night else "")
            + ("+decomposed" if (source is not None and step.value("dni") is None) else ""),
            license=base.license,
            source_url=base.source_url,
        )
        out.append(
            IrradianceComponents(
                time_utc=position.time_utc,
                point=point,
                ghi_w_m2=max(0.0, ghi),
                dni_w_m2=max(0.0, dni),
                dhi_w_m2=max(0.0, dhi),
                kind=base.kind,
                provenance=provenance,
                solar_elevation_deg=position.apparent_elevation_deg,
            )
        )
    return out


def power_estimates_from_forecast(
    *,
    series: WeatherSeries,
    point: GeoPoint,
    heading_deg: float | None,
    array: Any | None = None,
) -> tuple[list[Any], list[str]]:
    """Build a PV power series from a weather forecast at one point.

    Returns the estimates and a list of human-readable notes about anything that
    had to be skipped or assumed - the API passes those notes to the UI rather
    than hiding them.
    """
    power_series: Any = require_attr("rwi.energy.series", "power_series", capability="PV model")
    default_array: Any = get_active_array()
    chosen = array if array is not None else default_array

    times = [step.valid_time_utc for step in series.steps]
    if not times:
        return [], ["weather series contained no steps"]
    solar = solar_positions_for(point, times)
    irradiance = irradiance_from_series(series, solar, point=point)

    notes: list[str] = []
    samples: list[tuple[Any, ...]] = []
    skipped = 0
    for position, components in zip(solar, irradiance, strict=True):
        if components is None:
            skipped += 1
            continue
        step = series.nearest_step(position.time_utc, tolerance_s=1800.0)
        air = step.value("temperature_2m") if step else None
        wind = step.value("wind_speed_10m") if step else None
        if air is None:
            notes.append("air temperature missing: PV model used its documented assumption")
        if wind is None:
            notes.append("wind speed missing: PV model used its documented assumption")
        samples.append((position.time_utc, position, components, air, wind, heading_deg))
    if skipped:
        notes.append(f"{skipped} step(s) skipped: provider gave no usable irradiance")
    if not samples:
        return [], notes or ["no step had usable irradiance"]
    estimates = power_series(samples, chosen)
    return list(estimates), sorted(set(notes))


def energy_from_estimates(estimates: list[Any]) -> Any | None:
    if len(estimates) < 2:
        return None
    integrate: Any = require_attr(
        "rwi.energy.series", "integrate_energy", capability="energy integration"
    )
    return integrate(estimates)


def now_utc() -> datetime:
    return utc_now()


ROUTE_WEATHER_VARIABLES = (
    "temperature_2m",
    "wind_speed_10m",
    "wind_direction_10m",
    "wind_gusts_10m",
    "cloud_cover",
    "precipitation",
    "precipitation_probability",
    "pressure_msl",
    "ghi",
    "dni",
    "dhi",
)
MAX_TRAJECTORY_SAMPLES = 12
"""Upper bound on provider calls per request, to respect provider rate limits."""

ROUTE_TABLE_MAX_SAMPLES = 32
"""Hard cap for an explicit ``max_samples`` (the 960 km / 40 km route table plus
its control stops). A caller has to ask for it; the default stays at
:data:`MAX_TRAJECTORY_SAMPLES`."""


async def trajectory_weather(
    trajectory: Any,
    providers: dict[str, Any],
    *,
    variables: Sequence[str] = ROUTE_WEATHER_VARIABLES,
    tolerance_s: float = 5400.0,
) -> tuple[list[Any | None], list[str]]:
    """Forecast at each trajectory point, valid at that point's own ETA.

    Returns one entry per trajectory point, aligned 1:1 and ``None`` where the
    provider gave nothing usable, plus notes naming every gap. Alignment is what
    lets the strategy engine use these as per-segment conditions; silently
    dropping a point would shift the whole segment series.
    """
    from rwi.contracts import RouteWeatherSample
    from rwi.core.timebase import TimeWindow

    fetch_with_fallback: Any = require_attr(
        "rwi.providers.registry", "fetch_with_fallback", capability="weather providers"
    )
    notes: list[str] = []

    async def _one(point: Any) -> Any | None:
        window = TimeWindow(
            start_utc=min(utc_now(), point.eta_utc - timedelta(hours=1)),
            end_utc=point.eta_utc + timedelta(hours=1),
        )
        try:
            series = await fetch_with_fallback(
                providers, point.point, window, variables, kind=DataKind.FORECAST
            )
        except Exception as exc:
            notes.append(f"{point.distance_m / 1000:.0f} km: {type(exc).__name__}: {exc}")
            return None
        step = series.nearest_step(point.eta_utc, tolerance_s=tolerance_s)
        if step is None:
            notes.append(f"{point.distance_m / 1000:.0f} km: no forecast step near the ETA")
            return None
        wind_speed = step.value("wind_speed_10m")
        wind_from = step.value("wind_direction_10m")
        rel = None
        if wind_speed is not None and wind_from is not None:
            rel = relative_wind(
                vehicle_speed_mps=point.speed_mps,
                vehicle_heading_deg=point.heading_deg,
                wind_speed_mps=wind_speed,
                wind_from_deg=wind_from,
            )
        base = series.base_provenance()
        return RouteWeatherSample(
            trajectory_point=point,
            series_point=series.point,
            values=dict(step.values),
            lead_time_s=(point.eta_utc - base.retrieved_at_utc).total_seconds(),
            relative_wind=rel,
        )

    results = await asyncio.gather(*(_one(p) for p in trajectory.points))
    return list(results), sorted(set(notes))


def power_estimates_along_trajectory(
    trajectory: Any,
    samples: Sequence[Any | None],
    *,
    array: Any | None = None,
) -> tuple[list[Any], list[str]]:
    """PV power at each trajectory point, from that point's own forecast.

    The solar geometry uses each point's own coordinates and arrival time, so
    the generation estimate follows the vehicle rather than a fixed location.
    """
    power_series: Any = require_attr("rwi.energy.series", "power_series", capability="PV model")
    default_array: Any = get_active_array()
    chosen = array if array is not None else default_array

    notes: list[str] = []
    inputs: list[tuple[Any, ...]] = []
    for point, sample in zip(trajectory.points, samples, strict=True):
        solar = solar_positions_for(point.point, [point.eta_utc])[0]
        if sample is None:
            notes.append(f"{point.distance_m / 1000:.0f} km: no forecast, generation unknown")
            continue
        ghi = sample.values.get("ghi")
        if ghi is None or ghi.value is None:
            notes.append(f"{point.distance_m / 1000:.0f} km: provider gave no GHI")
            continue
        series_like = _single_step_series(sample, point)
        components = irradiance_from_series(series_like, [solar], point=point.point)[0]
        if components is None:
            notes.append(f"{point.distance_m / 1000:.0f} km: irradiance unusable")
            continue
        air = sample.values.get("temperature_2m")
        wind = sample.values.get("wind_speed_10m")
        inputs.append(
            (
                point.eta_utc,
                solar,
                components,
                air.value if air is not None else None,
                wind.value if wind is not None else None,
                point.heading_deg,
            )
        )
    if not inputs:
        return [], notes or ["no trajectory point had usable irradiance"]
    return list(power_series(inputs, chosen)), sorted(set(notes))


def _single_step_series(sample: Any, point: Any) -> Any:
    """Wrap one RouteWeatherSample as a one-step WeatherSeries.

    Reuses :func:`irradiance_from_series`, so the night-clipping and
    decomposition rules apply identically on the route path and the
    single-point path. One rule, one implementation.
    """
    from rwi.contracts import WeatherSeries, WeatherStep

    first = next(iter(sample.values.values()))
    base = first.provenance
    return WeatherSeries(
        point=sample.series_point,
        requested_point=point.point,
        provider=base.provider,
        dataset=base.dataset,
        kind=base.kind,
        model_name=base.model_name,
        model_version=base.model_version,
        model_init_time_utc=base.model_init_time_utc,
        retrieved_at_utc=base.retrieved_at_utc,
        spatial_resolution_km=base.spatial_resolution_km,
        temporal_resolution_s=base.temporal_resolution_s,
        license=base.license,
        source_url=base.source_url,
        steps=[WeatherStep(valid_time_utc=point.eta_utc, values=dict(sample.values))],
    )


POWER_BAND_ENSEMBLE_MODEL = "ecmwf_ifs025"
POWER_BAND_MAX_ENSEMBLE_CALLS = 4
"""Ensemble requests per route call. The Open-Meteo pool is weighted by data
volume and ~55 ensemble calls exhausted a day's quota once; the provider's
900 s cache keeps repeat views free."""
POWER_BAND_FETCH_TIMEOUT_S = 20.0
POWER_BAND_MIN_MEMBERS = 10
"""Below this many members the P10/P90 are the extreme order statistics."""
POWER_BAND_PERCENTILES = (10.0, 50.0, 90.0)
_GRID_DEG = 0.25


def _anchor_indices(count: int, limit: int) -> list[int]:
    if count <= limit:
        return list(range(count))
    if limit == 1:
        return [count // 2]
    return sorted({round(i * (count - 1) / (limit - 1)) for i in range(limit)})


async def power_band_along_trajectory(
    trajectory: Any,
    samples: Sequence[Any | None],
    provider: Any | None,
    *,
    array: Any | None = None,
    max_calls: int = POWER_BAND_MAX_ENSEMBLE_CALLS,
    model: str = POWER_BAND_ENSEMBLE_MODEL,
) -> tuple[list[Any], list[str]]:
    """P10/P50/P90 of net array power per trajectory point (ADR 0018).

    The ensemble GHI percentiles at each point's ETA are run through the same
    decomposition and PV model as the deterministic line, with temperature,
    wind and geometry held at the deterministic values. Bands are
    ``DataKind.PHYSICAL_MODEL`` with ``interval_probability=None``: the raw
    member spread is not calibrated.
    """
    import numpy as np

    from rwi.contracts import QuantileBand
    from rwi.core.provenance import Measured
    from rwi.core.timebase import TimeWindow
    from rwi.ensemble._common import member_values_at

    power_series: Any = require_attr("rwi.energy.series", "power_series", capability="PV model")
    chosen = array if array is not None else get_active_array()

    candidates = [
        (point, sample)
        for point, sample in zip(trajectory.points, samples, strict=True)
        if sample is not None
    ]
    if not candidates:
        return [], ["power band: no trajectory point had a forecast"]
    if provider is None or not provider.capabilities.supports_ensemble:
        return [], ["power band: no ensemble provider available"]

    # Spread the call budget evenly along the route, one call per 0.25 deg cell.
    anchors: dict[tuple[int, int], Any] = {}
    for i in _anchor_indices(len(candidates), max(1, max_calls)):
        pt = candidates[i][0]
        cell = (
            round(pt.point.latitude_deg / _GRID_DEG),
            round(pt.point.longitude_deg / _GRID_DEG),
        )
        anchors.setdefault(cell, pt)
    etas = [p.eta_utc for p, _ in candidates]
    window = TimeWindow(
        start_utc=min(etas) - timedelta(hours=1), end_utc=max(etas) + timedelta(hours=1)
    )

    async def _fetch(pt: Any) -> Any:
        return await asyncio.wait_for(
            provider.fetch_ensemble(pt.point, window, ["ghi"], models=model),
            timeout=POWER_BAND_FETCH_TIMEOUT_S,
        )

    anchor_points = list(anchors.values())
    results = await asyncio.gather(*(_fetch(p) for p in anchor_points), return_exceptions=True)
    notes: list[str] = []
    fetched: list[tuple[Any, Any]] = []
    for pt, res in zip(anchor_points, results, strict=True):
        if isinstance(res, BaseException):
            notes.append(
                f"power band: ensemble at {pt.distance_m / 1000:.0f} km unavailable "
                f"({type(res).__name__}: {res})"
            )
        else:
            fetched.append((pt, res))
    if not fetched:
        return [], notes or ["power band: ensemble unavailable"]

    bands: list[Any] = []
    max_offset_m = 0.0
    for point, sample in candidates:
        anchor, ens = min(fetched, key=lambda a: abs(a[0].distance_m - point.distance_m))
        offset_m = abs(anchor.distance_m - point.distance_m)
        members = member_values_at(ens, "ghi", point.eta_utc, tolerance_s=1800.0)
        km = f"{point.distance_m / 1000:.0f} km"
        if len(members) < POWER_BAND_MIN_MEMBERS:
            notes.append(f"power band: {km}: only {len(members)} ensemble GHI members")
            continue
        quantiles = [
            float(q) for q in np.percentile(members, POWER_BAND_PERCENTILES, method="linear")
        ]
        solar = solar_positions_for(point.point, [point.eta_utc])[0]
        rest = {k: v for k, v in sample.values.items() if k not in IRRADIANCE_VARIABLES}
        air = rest.get("temperature_2m")
        wind = rest.get("wind_speed_10m")
        inputs: list[tuple[Any, ...]] = []
        for pct, ghi in zip(POWER_BAND_PERCENTILES, quantiles, strict=True):
            ghi_value = Measured(
                variable="ghi",
                value=max(0.0, ghi),
                unit="W/m2",
                provenance=Provenance(
                    provider=ens.provider,
                    dataset="ensemble",
                    kind=DataKind.FORECAST,
                    retrieved_at_utc=ens.retrieved_at_utc,
                    valid_time_utc=point.eta_utc,
                    model_name=ens.model_name,
                    point=ens.point,
                    requested_point=point.point,
                    processing=f"member_percentile_{pct:g}:n={len(members)}",
                ),
            )
            proxy = sample.model_copy(update={"values": {"ghi": ghi_value, **rest}})
            series_like = _single_step_series(proxy, point)
            components = irradiance_from_series(series_like, [solar], point=point.point)[0]
            if components is None:
                break
            inputs.append(
                (
                    point.eta_utc,
                    solar,
                    components,
                    air.value if air is not None else None,
                    wind.value if wind is not None else None,
                    point.heading_deg,
                )
            )
        if len(inputs) != len(POWER_BAND_PERCENTILES):
            notes.append(f"power band: {km}: irradiance unusable")
            continue
        p10, p50, p90 = (e.net_power_w for e in power_series(inputs, chosen))
        if not p10 <= p50 <= p90:
            # Power is monotone in GHI for fixed geometry with the models used; if
            # that ever fails, show nothing rather than a reordered band.
            notes.append(f"power band: {km}: power not monotone in GHI, band withheld")
            continue
        max_offset_m = max(max_offset_m, offset_m)
        bands.append(
            QuantileBand(
                variable="net_power",
                unit="W",
                valid_time_utc=point.eta_utc,
                point=point.point,
                p10=p10,
                p50=p50,
                p90=p90,
                method=f"ensemble_ghi_propagation:{ens.model_name or model}",
                interval_probability=None,
                ml_derived=False,
                provenance=Provenance(
                    provider=ens.provider,
                    dataset="ensemble",
                    kind=DataKind.PHYSICAL_MODEL,
                    retrieved_at_utc=ens.retrieved_at_utc,
                    valid_time_utc=point.eta_utc,
                    model_name=ens.model_name or model,
                    point=ens.point,
                    requested_point=point.point,
                    spatial_resolution_km=25.0,
                    processing="ghi member percentiles -> decomposition -> pv model",
                    notes=f"{len(members)} members; ensemble cell {offset_m / 1000:.0f} km "
                    "along route from this point",
                ),
            )
        )
    if bands:
        notes.extend(
            [
                "power band: raw ensemble spread, not calibrated (interval_probability=null)",
                "power band: only GHI uncertainty; temperature and wind held at the "
                "deterministic forecast",
                f"power band: {len(fetched)} ensemble cell(s) of 25 km cover the route; "
                f"farthest point {max_offset_m / 1000:.0f} km from its cell",
                "power band: the line comes from the deterministic model and may lie "
                "outside the band",
            ]
        )
    return bands, sorted(set(notes), key=notes.index)
