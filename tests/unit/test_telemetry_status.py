"""Read-only spool status: counts, recent rate, newest window, never writes (ADR 0010)."""

import sqlite3
from datetime import UTC, datetime, timedelta
from pathlib import Path

from rwi.contracts import GeoPoint
from rwi.telemetry.onboard import SensorWindow
from rwi.telemetry.spool import SensorSpool
from rwi.telemetry.status import newest_end_utc, read_spool_status

T0 = datetime(2027, 8, 22, 3, 15, tzinfo=UTC)


def _w(stream: str, s: int, value: float = 1.0) -> SensorWindow:
    return SensorWindow(
        stream=stream,
        start_utc=T0 + timedelta(seconds=s),
        values={"ghi_wm2": value},
        position=GeoPoint(latitude_deg=-16.25, longitude_deg=133.37),
        sample_count=4,
    )


def test_missing_spool_is_reported_and_not_created(tmp_path: Path) -> None:
    path = tmp_path / "spool" / "sensors.sqlite3"
    status = read_spool_status(path, now=T0)
    assert not status.exists and status.streams == [] and status.error is None
    assert not path.exists() and not path.parent.exists()


def test_counts_recent_rate_newest_and_forwarding(tmp_path: Path) -> None:
    path = tmp_path / "spool.sqlite3"
    spool = SensorSpool(path)
    # Stream "a": an old window and 30 windows in the minute before now.
    spool.put([_w("a", -600)] + [_w("a", s, float(s)) for s in range(30)])
    spool.put([_w("b", -3600)])
    spool.mark_forwarded("archive", [_w("a", -600)], outcome="archived")
    spool.close()
    now = T0 + timedelta(seconds=30)

    status = read_spool_status(path, now=now, recent_span_s=60)

    assert status.exists and status.error is None
    a, b = status.streams
    assert (a.stream, a.window_count, a.recent_window_count) == ("a", 31, 30)
    assert a.windows_per_s == 0.5
    assert a.newest == _w("a", 29, 29.0)
    assert newest_end_utc(a) == T0 + timedelta(seconds=30)
    assert a.forwarded == {"archive": {"archived": 1}}
    assert (b.window_count, b.recent_window_count, b.forwarded) == (1, 0, {})


def test_a_file_that_is_not_a_spool_reports_an_error(tmp_path: Path) -> None:
    path = tmp_path / "other.sqlite3"
    with sqlite3.connect(path) as conn:
        conn.execute("CREATE TABLE x (y INTEGER)")
    status = read_spool_status(path, now=T0)
    assert status.exists and status.streams == []
    assert status.error is not None and "OperationalError" in status.error
