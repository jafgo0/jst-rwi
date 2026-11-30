"""GET /api/validation/bsrn serves only the stored compare_truth report (ADR 0017)."""

import json
from collections.abc import Iterator
from datetime import UTC, datetime
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from rwi.api.app import create_app
from rwi.config import get_settings
from rwi.core.geo import GeoPoint
from rwi.core.provenance import DataKind, Provenance
from rwi.validation.truth import Agreement, BiasStatistics, ClearSkyCheck

URL = "/api/validation/bsrn"
POINT = GeoPoint(latitude_deg=-23.798, longitude_deg=133.888)
T = datetime(2024, 8, 1, tzinfo=UTC)


@pytest.fixture
def truth_dir(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Iterator[Path]:
    monkeypatch.setenv("RWI_CACHE_DIR", str(tmp_path / "cache"))
    monkeypatch.setenv("RWI_TRUTH_DIR", str(tmp_path))
    get_settings.cache_clear()
    yield tmp_path
    get_settings.cache_clear()


def _get(params: dict[str, str] | None = None) -> tuple[int, dict]:
    with TestClient(create_app()) as c:
        r = c.get(URL, params=params)
    return r.status_code, r.json()


def _prov() -> Provenance:
    return Provenance(provider="rwi", dataset="truth", kind=DataKind.DERIVED, retrieved_at_utc=T)


def _agreement() -> Agreement:
    return Agreement(
        variable="ghi",
        unit="W/m2",
        n=10,
        mean_reference=600.0,
        mean_candidate=620.0,
        mean_bias=20.0,
        mae=25.0,
        rmse=30.0,
        relative_bias=0.033,
        energy_ratio=1.033,
    )


def test_missing_report_says_so(truth_dir: Path) -> None:
    status, body = _get()
    assert status == 200
    assert body["available"] is False and body["station"] == "asp"
    assert "compare_truth.py" in body["reason"]
    assert body["clear_sky_august"] is None and body["bias"] == []
    assert body["source_url"].endswith("/asp/")


def test_stored_report_round_trips(truth_dir: Path) -> None:
    check = ClearSkyCheck(
        point=POINT,
        first_utc=T,
        last_utc=T,
        n_minutes=100,
        n_lit_minutes=60,
        n_clear_minutes=40,
        ghi=_agreement(),
        dni=None,
        linke_turbidity_note="climatological",
        provenance=_prov(),
    )
    bias = BiasStatistics(
        candidate="era5",
        reference="bsrn asp",
        candidate_point=POINT,
        reference_point=POINT,
        separation_m=0.0,
        first_utc=T,
        last_utc=T,
        n_common_steps=10,
        agreement=_agreement(),
        provenance=_prov(),
    )
    report = {
        "station": "asp",
        "files": ["asp0824.dat.gz"],
        "clear_sky_august": check.model_dump(mode="json"),
        "bias": [bias.model_dump(mode="json")],
    }
    (truth_dir / "report-asp.json").write_text(json.dumps(report), encoding="utf-8")

    status, body = _get()
    assert status == 200 and body["available"] is True
    assert body["files"] == ["asp0824.dat.gz"] and body["written_at_utc"] is not None
    assert ClearSkyCheck.model_validate(body["clear_sky_august"]) == check
    assert [BiasStatistics.model_validate(b) for b in body["bias"]] == [bias]
    assert "no redistribution" in body["license"]


def test_unreadable_report_is_not_served(truth_dir: Path) -> None:
    (truth_dir / "report-asp.json").write_text('{"bias": [{"candidate": 1}]}', encoding="utf-8")
    status, body = _get()
    assert status == 200 and body["available"] is False
    assert body["reason"] == "report file unreadable: ValidationError"


def test_station_must_be_a_three_letter_code(truth_dir: Path) -> None:
    status, _ = _get({"station": "../x"})
    assert status == 422
