"""Frozen-run availability rule (ADR 0019): a backfilled run counts as recorded at init + 12 h."""

from __future__ import annotations

from datetime import timedelta
from pathlib import Path

from test_archive_support import T0, forecast_series, new_archive, observation_series

from rwi.archive.store import FROZEN_RUN_AVAILABLE_AFTER_S, FROZEN_RUN_DATASETS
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
