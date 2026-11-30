"""Retrospective-validation lookups.

``/ghi-bias`` is a point-wise GHI bias chip for the dashboard:
given a position, return what the quadrangulation (ECMWF-IFS, NASA POWER,
MERRA-2 against BoM-anchored SILO) at the nearest tabulated route point
said about which direction the models tend to miss. See
``rwi.validation.ghi_bias`` for what the numbers mean and do not mean.

``/bsrn`` serves the BSRN station report written by ``scripts/truth/compare_truth.py``
(ADR 0017): a clear-sky check and per-candidate hourly bias against the station. It
only reads that file; it never fetches or recomputes. Without the file it says so.
"""

from __future__ import annotations

import json
from datetime import UTC, datetime
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, ValidationError

from rwi.api.deps import LatQuery, LonQuery, resolve_point
from rwi.config import Settings, get_settings
from rwi.core.state import StateStore, get_state_store
from rwi.providers import bsrn
from rwi.validation.ghi_bias import load_default_table
from rwi.validation.truth import BiasStatistics, ClearSkyCheck

router = APIRouter(prefix="/api/validation", tags=["validation"])

StoreDep = Annotated[StateStore, Depends(get_state_store)]
SettingsDep = Annotated[Settings, Depends(get_settings)]


#: Beyond this radius from the nearest tabulated route point there is no
#: local bias evidence; the chip must say so rather than extrapolate a
#: Darwin bias figure to a point a thousand kilometres away.
BIAS_RELEVANT_RADIUS_KM = 100.0


@router.get("/ghi-bias")
async def read_ghi_bias(
    store: StoreDep,
    lat: Annotated[float | None, LatQuery] = None,
    lon: Annotated[float | None, LonQuery] = None,
    elev: Annotated[float | None, Query()] = None,
) -> dict[str, Any]:
    point = resolve_point(lat, lon, elev, store)
    table = load_default_table()
    nearest, distance_km = table.nearest(point.latitude_deg, point.longitude_deg)
    relevant = distance_km <= BIAS_RELEVANT_RADIUS_KM
    return {
        "nearest_point": nearest.name,
        "nearest_lat": nearest.lat,
        "nearest_lon": nearest.lon,
        "distance_km": round(distance_km, 1),
        "relevant": relevant,
        "relevant_radius_km": BIAS_RELEVANT_RADIUS_KM,
        "window_utc": {"start": table.window_utc[0], "end": table.window_utc[1]},
        "truth": table.truth,
        "unit": table.unit,
        "bias_vs_truth": {
            "ecmwf": nearest.bias_ecmwf,
            "power": nearest.bias_power,
            "merra2": nearest.bias_merra2,
            "median": nearest.bias_median,
            "mean": round(nearest.bias_mean, 1),
        },
        "note": table.note,
        "point_note": nearest.extra,
        "caveat": (
            "Historical signal from BWSC-2025 race week (6 points, 7 days) "
            "comparing gridded reanalyses against BoM-anchored SILO. NOT a "
            "measured error in today's forecast or clear-sky model: forecast "
            "error depends on run, lead time and local weather, and no "
            "station-measured bias has been attached to this dashboard. Use "
            "as awareness of a known 2025 disagreement, not as a correction."
        ),
    }


class BsrnReport(BaseModel):
    """The compare_truth.py report of one BSRN station, or why there is none."""

    station: str
    available: bool
    reason: str | None = None
    report_path: str
    written_at_utc: datetime | None = None
    files: list[str] = []
    clear_sky_august: ClearSkyCheck | None = None
    bias: list[BiasStatistics] = []
    license: str = bsrn.LICENSE
    source_url: str


@router.get("/bsrn")
async def read_bsrn_report(
    settings: SettingsDep,
    station: Annotated[str, Query(pattern="^[a-z]{3}$")] = "asp",
) -> BsrnReport:
    """Stored BSRN report: DERIVED clear-sky and bias statistics against station OBSERVATIONs."""
    path = settings.truth_dir / f"report-{station}.json"
    url = bsrn.source_url(station)
    if not path.is_file():
        return BsrnReport(
            station=station,
            report_path=str(path),
            source_url=url,
            available=False,
            reason=(
                "no report file: run scripts/truth/fetch_bsrn.py and then "
                "scripts/truth/compare_truth.py (needs the BSRN FTP account)"
            ),
        )
    written = datetime.fromtimestamp(path.stat().st_mtime, tz=UTC)
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        clear = raw.get("clear_sky_august")
        return BsrnReport(
            station=station,
            report_path=str(path),
            source_url=url,
            available=True,
            written_at_utc=written,
            files=[str(f) for f in raw.get("files", [])],
            clear_sky_august=ClearSkyCheck.model_validate(clear) if clear else None,
            bias=[BiasStatistics.model_validate(b) for b in raw.get("bias", [])],
        )
    except (OSError, ValueError, AttributeError, ValidationError) as exc:
        return BsrnReport(
            station=station,
            report_path=str(path),
            source_url=url,
            available=False,
            written_at_utc=written,
            reason=f"report file unreadable: {type(exc).__name__}",
        )
