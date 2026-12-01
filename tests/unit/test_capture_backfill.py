"""Resumable single-run backfill (ADR 0019): enumeration, checkpoints, retry, abort. No network."""

from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest

from rwi.capture.backfill import (
    IncompleteBackfillError,
    backfill_observations,
    backfill_single_runs,
    checkpoint_path,
    observation_checkpoint_path,
    run_inits,
    year_windows,
)
from rwi.capture.sites import DEFAULT_SITES
from rwi.core.errors import CapabilityNotSupportedError, ProviderUnavailableError
from rwi.providers.ghcnh import NoReportsError
from rwi.providers.openmeteo import SINGLE_RUN_FIRST_INIT

D0 = datetime(2026, 11, 2, tzinfo=UTC)
SITES = DEFAULT_SITES[:2]


class FakeProvider:
    """Returns a token per call; fails the scripted (run, site) calls."""

    def __init__(self, fail: dict[tuple[datetime, str], int] | None = None) -> None:
        self.fail = dict(fail or {})
        self.calls: list[tuple[datetime, str]] = []

    async def fetch_single_run(
        self, point: Any, run_init: datetime, variables: Any, **kw: Any
    ) -> tuple[datetime, str]:
        site = next(s.id for s in SITES if s.point == point)
        self.calls.append((run_init, site))
        key = (run_init, site)
        if self.fail.get(key, 0) > 0:
            self.fail[key] -= 1
            raise ProviderUnavailableError("503 from provider")
        return key


class FakeArchive:
    def __init__(self) -> None:
        self.recorded: list[Any] = []

    def record_series(self, series: Any) -> int:
        self.recorded.append(series)
        return 10


class Sleeps:
    def __init__(self) -> None:
        self.waits: list[float] = []

    async def __call__(self, s: float) -> None:
        self.waits.append(s)


async def _run(
    tmp_path: Path,
    provider: Any,
    runs: list[datetime],
    archive: FakeArchive | None = None,
    **kw: Any,
) -> Any:
    opts: dict[str, Any] = {"delay_s": 0.0, "attempts": 2, "backoff_s": 5.0, "sleep": Sleeps()}
    opts.update(kw)
    return await backfill_single_runs(
        provider,
        archive or FakeArchive(),
        sites=SITES,
        runs=runs,
        variables=["temperature_2m"],
        model="ecmwf_ifs",
        forecast_hours=240,
        parts_dir=tmp_path / "parts",
        **opts,
    )


def test_run_inits_lists_the_chosen_hours_inclusive_and_oldest_first() -> None:
    runs = run_inits(D0 + timedelta(minutes=30), D0 + timedelta(days=1), [0, 12])
    assert runs == [D0 + timedelta(hours=12), D0 + timedelta(days=1)]
    assert len(run_inits(D0, D0 + timedelta(days=1) - timedelta(seconds=1), [0, 6, 12, 18])) == 4


def test_run_inits_never_starts_before_the_documented_first_run() -> None:
    runs = run_inits(datetime(2024, 1, 1, tzinfo=UTC), SINGLE_RUN_FIRST_INIT, [0])
    assert runs == [SINGLE_RUN_FIRST_INIT]


@pytest.mark.parametrize("hours", [[], [3], [0, 24]])
def test_run_inits_refuses_hours_that_are_not_ifs_runs(hours: list[int]) -> None:
    with pytest.raises(ValueError, match="subset"):
        run_inits(D0, D0 + timedelta(days=1), hours)


async def test_fetches_every_run_site_and_checkpoints_it(tmp_path: Path) -> None:
    runs = [D0, D0 + timedelta(hours=6)]
    archive = FakeArchive()
    report = await _run(tmp_path, FakeProvider(), runs, archive, delay_s=1.0)

    assert (report.total, report.fetched, report.skipped, report.rows_written) == (4, 4, 0, 40)
    assert len(archive.recorded) == 4
    for r in runs:
        for s in SITES:
            assert checkpoint_path(tmp_path / "parts", "ecmwf_ifs", r, s.id).exists()


async def test_a_rerun_skips_what_is_already_checkpointed(tmp_path: Path) -> None:
    runs = [D0, D0 + timedelta(hours=6)]
    await _run(tmp_path, FakeProvider(), runs[:1])
    provider = FakeProvider()
    report = await _run(tmp_path, provider, runs)

    assert (report.fetched, report.skipped) == (2, 2)
    assert {r for r, _ in provider.calls} == {runs[1]}


async def test_a_transient_failure_is_retried_with_backoff(tmp_path: Path) -> None:
    sleeps = Sleeps()
    provider = FakeProvider({(D0, SITES[0].id): 2})
    report = await _run(tmp_path, provider, [D0], attempts=3, backoff_s=5.0, sleep=sleeps)

    assert report.fetched == 2
    assert sleeps.waits == [5.0, 10.0]
    assert provider.calls.count((D0, SITES[0].id)) == 3


async def test_a_gap_is_reported_at_the_end_and_left_unchecked(tmp_path: Path) -> None:
    runs = [D0, D0 + timedelta(hours=6)]
    provider = FakeProvider({(D0, SITES[0].id): 99})
    with pytest.raises(IncompleteBackfillError, match="Rerun the same command") as exc:
        await _run(tmp_path, provider, runs)

    assert exc.value.aborted is False
    assert len(exc.value.failures) == 1
    assert not checkpoint_path(tmp_path / "parts", "ecmwf_ifs", D0, SITES[0].id).exists()
    assert checkpoint_path(tmp_path / "parts", "ecmwf_ifs", runs[1], SITES[1].id).exists()


async def test_consecutive_failures_stop_the_backfill_early(tmp_path: Path) -> None:
    runs = [D0 + timedelta(hours=6 * i) for i in range(4)]
    provider = FakeProvider({(r, s.id): 99 for r in runs for s in SITES})
    with pytest.raises(IncompleteBackfillError) as exc:
        await _run(tmp_path, provider, runs, max_consecutive_failures=3)

    assert exc.value.aborted is True
    assert len(exc.value.failures) == 3
    assert len(provider.calls) == 3 * 2  # three items, two attempts each, then stop


async def test_an_unsupported_request_is_not_retried(tmp_path: Path) -> None:
    class Unsupported(FakeProvider):
        async def fetch_single_run(self, *a: Any, **kw: Any) -> Any:
            self.calls.append((D0, "x"))
            raise CapabilityNotSupportedError("before 2024-03-14")

    provider = Unsupported()
    with pytest.raises(CapabilityNotSupportedError):
        await _run(tmp_path, provider, [D0])
    assert len(provider.calls) == 1


@pytest.mark.parametrize(
    "kw",
    [
        {"delay_s": -1.0},
        {"attempts": 0},
        {"backoff_s": -1.0},
        {"max_consecutive_failures": 0},
    ],
)
async def test_bad_arguments_are_refused(tmp_path: Path, kw: dict[str, Any]) -> None:
    with pytest.raises(ValueError):
        await _run(tmp_path, FakeProvider(), [D0], **kw)


# -- station observations (ADR 0020) -----------------------------------------------------

OBS_NOW = datetime(2026, 12, 1, 12, 0, tzinfo=UTC)


class FakeObsProvider:
    """Returns (year, site) per call; fails or empties the scripted (year, site) calls."""

    name = "fake-obs"

    def __init__(
        self,
        fail: dict[tuple[int, str], int] | None = None,
        empty: set[tuple[int, str]] | None = None,
    ) -> None:
        self.fail = dict(fail or {})
        self.empty = set(empty or ())
        self.calls: list[tuple[int, str, datetime, datetime]] = []

    async def fetch_observations(self, point: Any, window: Any, variables: Any) -> Any:
        site = next(s.id for s in SITES if s.point == point)
        year = window.start_utc.year
        self.calls.append((year, site, window.start_utc, window.end_utc))
        key = (year, site)
        if key in self.empty:
            raise NoReportsError(f"no reports for {site} in {year}")
        if self.fail.get(key, 0) > 0:
            self.fail[key] -= 1
            raise ProviderUnavailableError("503 from provider")
        return key


async def _obs(
    tmp_path: Path,
    provider: Any,
    start: datetime,
    end: datetime,
    archive: FakeArchive | None = None,
    **kw: Any,
) -> Any:
    opts: dict[str, Any] = {
        "delay_s": 0.0,
        "attempts": 2,
        "backoff_s": 5.0,
        "sleep": Sleeps(),
        "now": OBS_NOW,
    }
    opts.update(kw)
    return await backfill_observations(
        provider,
        archive or FakeArchive(),
        sites=SITES,
        start=start,
        end=end,
        variables=["temperature_2m"],
        parts_dir=tmp_path / "parts",
        **opts,
    )


def test_year_windows_split_on_calendar_years_and_clip_to_the_range() -> None:
    start = datetime(2024, 3, 14, 6, tzinfo=UTC)
    end = datetime(2026, 2, 1, tzinfo=UTC)
    assert year_windows(start, end) == [
        (2024, start, datetime(2024, 12, 31, 23, 59, 59, tzinfo=UTC)),
        (2025, datetime(2025, 1, 1, tzinfo=UTC), datetime(2025, 12, 31, 23, 59, 59, tzinfo=UTC)),
        (2026, datetime(2026, 1, 1, tzinfo=UTC), end),
    ]
    assert year_windows(start, start) == [(2024, start, start)]
    with pytest.raises(ValueError, match="before start"):
        year_windows(end, start)


async def test_only_finished_whole_years_are_checkpointed(tmp_path: Path) -> None:
    archive = FakeArchive()
    provider = FakeObsProvider()
    start = datetime(2024, 3, 14, tzinfo=UTC)  # 2024 partial, 2025 whole, 2026 current
    report = await _obs(tmp_path, provider, start, OBS_NOW, archive)
    assert (report.total, report.fetched, report.skipped, report.empty) == (6, 6, 0, 0)
    assert report.rows_written == 60
    assert len(archive.recorded) == 6
    marked = {
        (y, s.id)
        for y in (2024, 2025, 2026)
        for s in SITES
        if observation_checkpoint_path(tmp_path / "parts", "fake-obs", y, s.id).exists()
    }
    assert marked == {(2025, s.id) for s in SITES}


async def test_rerun_skips_checkpointed_years_and_refetches_the_rest(tmp_path: Path) -> None:
    start = datetime(2025, 1, 1, tzinfo=UTC)
    await _obs(tmp_path, FakeObsProvider(), start, OBS_NOW)
    again = FakeObsProvider()
    report = await _obs(tmp_path, again, start, OBS_NOW)
    assert (report.fetched, report.skipped) == (2, 2)
    assert {(y, s) for y, s, _, _ in again.calls} == {(2026, s.id) for s in SITES}


async def test_station_year_without_reports_is_empty_not_a_failure(tmp_path: Path) -> None:
    site = SITES[0].id
    provider = FakeObsProvider(empty={(2025, site)})
    sleeps = Sleeps()
    report = await _obs(
        tmp_path,
        provider,
        datetime(2025, 1, 1, tzinfo=UTC),
        datetime(2025, 12, 31, 23, 59, 59, tzinfo=UTC),
        sleep=sleeps,
    )
    assert (report.fetched, report.empty, report.failures) == (1, 1, [])
    assert [c[:2] for c in provider.calls].count((2025, site)) == 1  # not retried
    assert sleeps.waits == []
    # a finished year with no reports will not grow: checkpointed like a fetched one
    assert observation_checkpoint_path(tmp_path / "parts", "fake-obs", 2025, site).exists()


async def test_transient_errors_retry_with_exponential_backoff(tmp_path: Path) -> None:
    site = SITES[0].id
    provider = FakeObsProvider(fail={(2025, site): 2})
    sleeps = Sleeps()
    report = await _obs(
        tmp_path,
        provider,
        datetime(2025, 1, 1, tzinfo=UTC),
        datetime(2025, 6, 1, tzinfo=UTC),
        attempts=3,
        sleep=sleeps,
    )
    assert report.fetched == 2
    assert sleeps.waits == [5.0, 10.0]


async def test_failed_site_year_is_reported_and_not_checkpointed(tmp_path: Path) -> None:
    site = SITES[0].id
    provider = FakeObsProvider(fail={(2025, site): 9})
    with pytest.raises(IncompleteBackfillError) as info:
        await _obs(
            tmp_path,
            provider,
            datetime(2025, 1, 1, tzinfo=UTC),
            datetime(2025, 12, 31, 23, 59, 59, tzinfo=UTC),
        )
    assert not info.value.aborted
    assert info.value.failures == [f"2025 {site}: 503 from provider"]
    assert not observation_checkpoint_path(tmp_path / "parts", "fake-obs", 2025, site).exists()
    assert observation_checkpoint_path(tmp_path / "parts", "fake-obs", 2025, SITES[1].id).exists()


async def test_consecutive_failures_abort_the_pass(tmp_path: Path) -> None:
    provider = FakeObsProvider(fail={(y, s.id): 9 for y in (2024, 2025) for s in SITES})
    with pytest.raises(IncompleteBackfillError) as info:
        await _obs(
            tmp_path,
            provider,
            datetime(2024, 1, 1, tzinfo=UTC),
            datetime(2025, 12, 31, tzinfo=UTC),
            max_consecutive_failures=3,
        )
    assert info.value.aborted
    assert len(info.value.failures) == 3


async def test_unsupported_capability_stops_at_once(tmp_path: Path) -> None:
    class NoStation(FakeObsProvider):
        async def fetch_observations(self, point: Any, window: Any, variables: Any) -> Any:
            raise CapabilityNotSupportedError("no station within range")

    with pytest.raises(CapabilityNotSupportedError):
        await _obs(tmp_path, NoStation(), datetime(2025, 1, 1, tzinfo=UTC), OBS_NOW)


async def test_ghcnh_backfill_archives_observations(tmp_path: Path) -> None:
    """Real adapter + real archive: GHCNh rows land as OBSERVATION from noaa-ghcnh."""
    import sqlite3

    import respx
    from test_archive_support import new_archive
    from test_provider_ghcnh import URL_2024, _row, make, psv

    darwin = next(s for s in DEFAULT_SITES if s.id == "darwin")
    text = psv(_row("2024-06-01T00:00:00", temperature="21.5"))
    archive = new_archive(tmp_path)
    with respx.mock:
        respx.get(URL_2024).respond(200, text=text)
        report = await backfill_observations(
            make(tmp_path),
            archive,
            sites=[darwin],
            start=datetime(2024, 6, 1, tzinfo=UTC),
            end=datetime(2024, 6, 2, tzinfo=UTC),
            variables=["temperature_2m"],
            parts_dir=tmp_path / "parts",
            delay_s=0.0,
            now=OBS_NOW,
        )
    assert report.fetched == 1 and report.rows_written >= 1
    archive.close()
    with sqlite3.connect(archive.path) as db:
        rows = db.execute(
            "SELECT s.provider, s.kind, v.value FROM value v JOIN series s ON s.id = v.series_id "
            "WHERE v.variable = 'temperature_2m'"
        ).fetchall()
    assert rows == [("noaa-ghcnh", "observation", 21.5)]
