"""On-board sensor status for the system view (ADR 0010).

``GET /api/telemetry/sensors`` reports, per sensor stream, whether it is configured,
how many 1 s windows the edge spool holds, the window rate over the last minute and
the newest window's raw values. Those values are spooled window means: quality flags
and the ML-01 level gate are applied only at archive time, so every value here is
flagged ``unvalidated``. The endpoint only reads the spool; it never starts a reader.
"""

from datetime import datetime
from typing import Annotated

from fastapi import APIRouter, Depends
from pydantic import BaseModel

from rwi.config import Settings, get_settings
from rwi.core.geo import GeoPoint
from rwi.core.provenance import DataKind, Provenance, QualityFlag
from rwi.core.timebase import utc_now
from rwi.telemetry.airmar import AIRMAR_STREAM
from rwi.telemetry.ingest import ONBOARD_PROVIDER
from rwi.telemetry.ml01 import ML01_STREAM
from rwi.telemetry.status import RATE_SPAN_S, StreamStatus, newest_end_utc, read_spool_status

router = APIRouter(prefix="/api/telemetry", tags=["telemetry"])

SettingsDep = Annotated[Settings, Depends(get_settings)]

_LABELS = {ML01_STREAM: "EKO ML-01", AIRMAR_STREAM: "Airmar 200WX"}
# Unit by key suffix, longest first so "_degc" is not read as "_deg" (SensorWindow docs).
_SUFFIX_UNITS = (
    ("_percent", "%"),
    ("_degc", "degC"),
    ("_wm2", "W/m2"),
    ("_mps", "m/s"),
    ("_deg", "deg"),
    ("_pa", "Pa"),
    ("_mv_max", "mV"),
    ("_mv", "mV"),
    ("_m", "m"),
)
_PROCESSING = (
    "raw 1 s spool window mean; QC flags and the ML-01 level gate are applied only when "
    "the window is archived"
)


class SensorValue(BaseModel):
    key: str
    value: float
    unit: str | None


class SensorStatus(BaseModel):
    stream: str
    label: str
    serial: str | None
    configured: bool
    window_count: int
    recent_window_count: int
    recent_span_s: int
    windows_per_s: float
    last_end_utc: datetime | None
    age_s: float | None
    stale: bool | None
    sample_count: int | None
    values: list[SensorValue]
    position: GeoPoint | None
    fix_method: str | None
    satellites: int | None
    hdop: float | None
    notes: list[str]
    forwarded: dict[str, dict[str, int]]
    quality: QualityFlag | None
    provenance: Provenance | None


class TelemetrySensors(BaseModel):
    generated_at_utc: datetime
    onboard_enabled: bool
    spool_path: str
    spool_exists: bool
    spool_error: str | None
    stale_limit_s: float
    sensors: list[SensorStatus]


def _unit(key: str) -> str | None:
    for suffix, unit in _SUFFIX_UNITS:
        if key.endswith(suffix):
            return unit
    return None


def _sensor(
    stream: str,
    serial: str | None,
    st: StreamStatus | None,
    now: datetime,
    stale_limit_s: float,
    span_s: int,
) -> SensorStatus:
    w = st.newest if st is not None else None
    end = newest_end_utc(st) if st is not None else None
    age = (now - end).total_seconds() if end is not None else None
    provenance = None
    if w is not None and end is not None:
        provenance = Provenance(
            provider=ONBOARD_PROVIDER,
            dataset=stream,
            kind=DataKind.OBSERVATION,
            retrieved_at_utc=end,
            valid_time_utc=end,
            observation_time_utc=end,
            model_name=serial,
            point=w.position,
            temporal_resolution_s=w.width_s,
            processing=_PROCESSING,
        )
    return SensorStatus(
        stream=stream,
        label=_LABELS.get(stream, stream),
        serial=serial,
        configured=serial is not None,
        window_count=st.window_count if st else 0,
        recent_window_count=st.recent_window_count if st else 0,
        recent_span_s=st.recent_span_s if st else span_s,
        windows_per_s=st.windows_per_s if st else 0.0,
        last_end_utc=end,
        age_s=age,
        stale=None if age is None else age > stale_limit_s,
        sample_count=w.sample_count if w else None,
        values=[SensorValue(key=k, value=v, unit=_unit(k)) for k, v in sorted(w.values.items())]
        if w
        else [],
        position=w.position if w else None,
        fix_method=w.fix_method if w else None,
        satellites=w.satellites if w else None,
        hdop=w.hdop if w else None,
        notes=list(w.notes) if w else [],
        forwarded=st.forwarded if st else {},
        quality=QualityFlag.UNVALIDATED if w else None,
        provenance=provenance,
    )


@router.get("/sensors")
async def read_sensors(settings: SettingsDep) -> TelemetrySensors:
    """Per-stream spool status; values are raw OBSERVATION window means, flagged unvalidated."""
    now = utc_now()
    status = read_spool_status(settings.sensor_spool_path, now=now, recent_span_s=RATE_SPAN_S)
    by_stream = {s.stream: s for s in status.streams}
    serials = {ML01_STREAM: settings.ml01_serial, AIRMAR_STREAM: settings.airmar_serial}
    streams = [ML01_STREAM, AIRMAR_STREAM, *sorted(set(by_stream) - set(serials))]
    limit = settings.max_observation_age_s
    return TelemetrySensors(
        generated_at_utc=now,
        onboard_enabled=settings.onboard_sensors_enabled,
        spool_path=status.path,
        spool_exists=status.exists,
        spool_error=status.error,
        stale_limit_s=limit,
        sensors=[
            _sensor(s, serials.get(s), by_stream.get(s), now, limit, RATE_SPAN_S) for s in streams
        ],
    )
