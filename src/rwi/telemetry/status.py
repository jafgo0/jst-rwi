"""Read-only status of the on-board sensor spool (ADR 0010).

Answers "is this sensor delivering, how often, and what did it last say" for the
dashboard's system view. It opens an existing spool file for SELECTs only: no schema
is created, no row is written, a missing file is reported as missing. The values are
the raw 1 s window means as spooled; QC flags and the ML-01 level gate are applied
only when :mod:`rwi.telemetry.ingest` archives them, so nothing here is validated.
"""

import sqlite3
from contextlib import closing
from datetime import UTC, datetime
from pathlib import Path

from pydantic import BaseModel, ConfigDict

from rwi.core.timebase import ensure_utc
from rwi.telemetry.onboard import SensorWindow

#: Span over which the window rate is counted. A counting window, not a quality limit:
#: staleness is judged against ``Settings.max_observation_age_s`` by the caller.
RATE_SPAN_S = 60


class StreamStatus(BaseModel):
    """Spool statistics of one stream at ``now``."""

    model_config = ConfigDict(frozen=True)

    stream: str
    window_count: int
    recent_window_count: int
    recent_span_s: int
    newest: SensorWindow | None
    forwarded: dict[str, dict[str, int]]
    """sink -> outcome -> number of windows of this stream."""

    @property
    def windows_per_s(self) -> float:
        """Closed windows per second over the recent span (1.0 = one every second)."""
        return self.recent_window_count / self.recent_span_s


class SpoolStatus(BaseModel):
    """What the spool file holds, per stream."""

    model_config = ConfigDict(frozen=True)

    path: str
    exists: bool
    error: str | None = None
    streams: list[StreamStatus] = []


def read_spool_status(
    path: Path | str, *, now: datetime, recent_span_s: int = RATE_SPAN_S
) -> SpoolStatus:
    """Per-stream counts, recent rate and newest window of an existing spool; never writes."""
    p = Path(path)
    if not p.is_file():
        return SpoolStatus(path=str(p), exists=False)
    cutoff = int(ensure_utc(now).timestamp()) - recent_span_s
    try:
        with closing(sqlite3.connect(f"file:{p}?mode=ro", uri=True)) as conn:
            counts = conn.execute(
                "SELECT stream, COUNT(*), MAX(start_s), SUM(start_s >= ?) "
                "FROM windows GROUP BY stream ORDER BY stream",
                (cutoff,),
            ).fetchall()
            forwarded: dict[str, dict[str, dict[str, int]]] = {}
            for stream, sink, outcome, n in conn.execute(
                "SELECT stream, sink, outcome, COUNT(*) FROM forwarded "
                "GROUP BY stream, sink, outcome"
            ):
                forwarded.setdefault(str(stream), {}).setdefault(str(sink), {})[str(outcome)] = int(
                    n
                )
            streams = []
            for stream, total, newest_s, recent in counts:
                row = conn.execute(
                    "SELECT payload FROM windows WHERE stream = ? AND start_s = ?",
                    (stream, newest_s),
                ).fetchone()
                streams.append(
                    StreamStatus(
                        stream=str(stream),
                        window_count=int(total),
                        recent_window_count=int(recent or 0),
                        recent_span_s=recent_span_s,
                        newest=SensorWindow.model_validate_json(row[0]) if row else None,
                        forwarded=forwarded.get(str(stream), {}),
                    )
                )
    except sqlite3.Error as exc:
        return SpoolStatus(path=str(p), exists=True, error=f"{type(exc).__name__}: {exc}")
    return SpoolStatus(path=str(p), exists=True, streams=streams)


def newest_end_utc(status: StreamStatus) -> datetime | None:
    """End of the stream's newest spooled window, UTC, or None if it has none."""
    if status.newest is None:
        return None
    return status.newest.end_utc.astimezone(UTC)


__all__ = ["RATE_SPAN_S", "SpoolStatus", "StreamStatus", "newest_end_utc", "read_spool_status"]
