"""Frozen-run availability rule (ADR 0019): a backfilled run counts as recorded at init + 12 h."""

from __future__ import annotations

from datetime import timedelta
from pathlib import Path

from test_archive_support import T0, forecast_series, new_archive, observation_series

from rwi.archive.store import FROZEN_RUN_AVAILABLE_AFTER_S, FROZEN_RUN_DATASETS
from rwi.core.geo import GeoPoint
from rwi.providers.openmeteo import SINGLE_RUN_DATASET

INIT = T0 - timedelta(hours=24)
LATE = T0 + timedelta(days=30)  # downloaded a month after every valid time
VALID = (
    INIT + timedelta(hours=6),  # recorded (init + 12 h) after valid -> dropped
    INIT + timedelta(hours=12),  # recorded exactly at valid -> dropped (not strictly before)
    INIT + timedelta(hours=13),  # paired
    T0,  # paired, lead 24 h
)


def _seed(archive, *, dataset: str) -> None:  # type: ignore[no-untyped-def]
    archive.record_series(observation_series(times=VALID))
    archive.record_series(
        forecast_series(
            valid_times=VALID, init=INIT, retrieved=LATE, model_name="ecmwf_ifs", dataset=dataset
        )
    )


def test_frozen_dataset_is_the_provider_single_run_dataset() -> None:
    assert FROZEN_RUN_DATASETS == (SINGLE_RUN_DATASET,)
    assert FROZEN_RUN_AVAILABLE_AFTER_S == 12 * 3600


def test_backfilled_run_pairs_as_recorded_twelve_hours_after_init(tmp_path: Path) -> None:
    with new_archive(tmp_path) as archive:
        _seed(archive, dataset=SINGLE_RUN_DATASET)
        pairs, report = archive.pairs_with_report(variable="wind_speed_10m")

    assert sorted(p.valid_time_utc for p in pairs) == [VALID[2], VALID[3]]
    recorded = INIT + timedelta(seconds=FROZEN_RUN_AVAILABLE_AFTER_S)
    assert {p.forecast_recorded_at_utc for p in pairs} == {recorded}
    assert all(p.forecast_recorded_at_utc < p.valid_time_utc for p in pairs)
    assert report.candidates == 4
    assert report.dropped_recorded_after_valid == 2
    assert report.emitted == 2


def test_the_archive_keeps_the_real_download_time(tmp_path: Path) -> None:
    with new_archive(tmp_path) as archive:
        _seed(archive, dataset=SINGLE_RUN_DATASET)
        row = archive._conn.execute(  # inspecting the stored truth directly
            "SELECT DISTINCT v.retrieved_at_utc FROM value v"
            " JOIN series s ON s.id = v.series_id WHERE s.dataset = ?",
            (SINGLE_RUN_DATASET,),
        ).fetchall()
    assert len(row) == 1
    assert row[0][0] == int(LATE.timestamp())


def test_the_same_late_download_from_any_other_dataset_is_still_dropped(tmp_path: Path) -> None:
    with new_archive(tmp_path) as archive:
        _seed(archive, dataset="forecast")
        pairs, report = archive.pairs_with_report(variable="wind_speed_10m")

    assert pairs == []
    assert report.dropped_recorded_after_valid == 4


def test_a_frozen_run_downloaded_live_keeps_its_earlier_download_time(tmp_path: Path) -> None:
    early = INIT + timedelta(hours=7)  # downloaded before init + 12 h -> min() picks it
    with new_archive(tmp_path) as archive:
        archive.record_series(observation_series(times=VALID))
        archive.record_series(
            forecast_series(
                valid_times=VALID,
                init=INIT,
                retrieved=early,
                model_name="ecmwf_ifs",
                dataset=SINGLE_RUN_DATASET,
            )
        )
        pairs, report = archive.pairs_with_report(variable="wind_speed_10m")

    assert sorted(p.valid_time_utc for p in pairs) == [VALID[1], VALID[2], VALID[3]]
    assert {p.forecast_recorded_at_utc for p in pairs} == {early}
    assert report.dropped_recorded_after_valid == 1


def _seed_live_and_frozen(archive, *, live_model: str) -> None:  # type: ignore[no-untyped-def]
    """Live capture got valid times 0-2 of the run; the backfill got all four."""
    archive.record_series(observation_series(times=VALID))
    archive.record_series(
        forecast_series(
            valid_times=VALID[:3],
            init=INIT,
            retrieved=INIT + timedelta(hours=7),
            model_name=live_model,
        )
    )
    archive.record_series(
        forecast_series(
            valid_times=VALID,
            value=11.0,
            init=INIT,
            retrieved=LATE,
            model_name="ecmwf_ifs",
            dataset=SINGLE_RUN_DATASET,
            point=GeoPoint(latitude_deg=-12.5, longitude_deg=130.875),  # the API's grid cell
        )
    )


def test_a_run_both_captured_live_and_backfilled_is_scored_once(tmp_path: Path) -> None:
    with new_archive(tmp_path) as archive:
        _seed_live_and_frozen(archive, live_model="ecmwf_ifs")
        pairs, report = archive.pairs_with_report(variable="wind_speed_10m")

    by_time = {p.valid_time_utc: p for p in pairs}
    assert sorted(by_time) == [VALID[1], VALID[2], VALID[3]]
    assert len(pairs) == 3
    # The overlap keeps the live copy (real download time); the lead the live capture
    # never had comes from the backfill.
    assert by_time[VALID[2]].forecast_value == 10.0
    assert by_time[VALID[2]].forecast_recorded_at_utc == INIT + timedelta(hours=7)
    assert by_time[VALID[3]].forecast_value == 11.0
    assert report.dropped_duplicate_run == 1
    assert report.eligible == report.unmatched + report.dropped_duplicate_run + report.emitted


def test_a_different_model_is_not_a_duplicate(tmp_path: Path) -> None:
    with new_archive(tmp_path) as archive:
        _seed_live_and_frozen(archive, live_model="ecmwf_ifs025")
        pairs, report = archive.pairs_with_report(variable="wind_speed_10m")

    assert report.dropped_duplicate_run == 0
    assert len(pairs) == 4
