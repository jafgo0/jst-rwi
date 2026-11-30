"""GET /api/telemetry/sensors reads the spool and labels raw values honestly (ADR 0010)."""

from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from rwi.api.app import create_app
from rwi.config import get_settings
from rwi.contracts import GeoPoint
from rwi.telemetry.airmar import AIRMAR_STREAM
from rwi.telemetry.ml01 import ML01_STREAM
from rwi.telemetry.onboard import SensorWindow
from rwi.telemetry.spool import SensorSpool

URL = "/api/telemetry/sensors"


@pytest.fixture
def spool_path(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Iterator[Path]:
    path = tmp_path / "spool" / "sensors.sqlite3"
    monkeypatch.setenv("RWI_CACHE_DIR", str(tmp_path / "cache"))
    monkeypatch.setenv("RWI_SENSOR_SPOOL_PATH", str(path))
    monkeypatch.setenv("RWI_ML01_SERIAL", "S-TEST-1")
    monkeypatch.delenv("RWI_AIRMAR_SERIAL", raising=False)
    monkeypatch.setenv("RWI_MAX_OBSERVATION_AGE_S", "300")
    get_settings.cache_clear()
    yield path
    get_settings.cache_clear()


def _get() -> dict:
    with TestClient(create_app()) as c:
        r = c.get(URL)
    assert r.status_code == 200
    return r.json()


def _w(stream: str, start: datetime, values: dict[str, float]) -> SensorWindow:
    return SensorWindow(
        stream=stream,
        start_utc=start,
        values=values,
        position=GeoPoint(latitude_deg=-19.6, longitude_deg=134.2),
        sample_count=10,
    )


def test_no_spool_lists_known_sensors_without_inventing_data(spool_path: Path) -> None:
    body = _get()
    assert body["spool_exists"] is False and body["stale_limit_s"] == 300
    assert not spool_path.exists()
    by = {s["stream"]: s for s in body["sensors"]}
    assert set(by) == {ML01_STREAM, AIRMAR_STREAM}
    ml, am = by[ML01_STREAM], by[AIRMAR_STREAM]
    assert (ml["label"], ml["configured"], ml["serial"]) == ("EKO ML-01", True, "S-TEST-1")
    assert (am["label"], am["configured"]) == ("Airmar 200WX", False)
    for s in (ml, am):
        assert s["window_count"] == 0 and s["values"] == []
        assert s["last_end_utc"] is None and s["stale"] is None
        assert s["quality"] is None and s["provenance"] is None


def test_spooled_windows_are_unvalidated_observations_with_units(spool_path: Path) -> None:
    now = datetime.now(UTC).replace(microsecond=0)
    spool = SensorSpool(spool_path)
    spool.put([_w(ML01_STREAM, now - timedelta(seconds=s), {"ghi_wm2": 850.0}) for s in (3, 2)])
    spool.put(
        [
            _w(
                AIRMAR_STREAM,
                now - timedelta(hours=1),
                {"air_temp_degc": 31.5, "wind_dir_deg": 120.0, "altitude_m": 210.0},
            )
        ]
    )
    spool.put([_w("mystery", now - timedelta(seconds=5), {"x": 1.0})])
    spool.close()

    body = _get()
    by = {s["stream"]: s for s in body["sensors"]}
    assert list(by) == [ML01_STREAM, AIRMAR_STREAM, "mystery"]

    ml = by[ML01_STREAM]
    assert ml["window_count"] == 2 and ml["recent_window_count"] == 2
    assert ml["values"] == [{"key": "ghi_wm2", "value": 850.0, "unit": "W/m2"}]
    assert ml["stale"] is False and ml["quality"] == "unvalidated"
    prov = ml["provenance"]
    assert prov["provider"] == "jst-onboard" and prov["dataset"] == ML01_STREAM
    assert prov["kind"] == "observation" and prov["model_name"] == "S-TEST-1"
    assert prov["valid_time_utc"] == ml["last_end_utc"]
    assert prov["point"]["latitude_deg"] == -19.6

    am = by[AIRMAR_STREAM]
    assert am["stale"] is True and am["recent_window_count"] == 0
    assert {v["key"]: v["unit"] for v in am["values"]} == {
        "air_temp_degc": "degC",
        "wind_dir_deg": "deg",
        "altitude_m": "m",
    }
    assert by["mystery"]["values"][0]["unit"] is None
