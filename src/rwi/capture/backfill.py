"""Backfill frozen ECMWF IFS runs into the archive from the Open-Meteo Single Runs API.

The live capture worker only sees runs as they happen, leads 0-48 h, and it misses
runs. This walks every run between two dates x every capture site, fetches the exact
run (``run=``) and records it through the archive's idempotent ``record_series``. The
archive pairs those values under the frozen-run availability rule (ADR 0019), so a run
downloaded today is scored as if it had been recorded 12 h after its init.

Resumable like the climatology build: each (model, run, site) that has been written to
the archive leaves an empty checkpoint file, and a rerun skips it. A rerun without the
checkpoints is still safe, only slower: the archive writes nothing it already holds.

`backfill_observations` does the same for station history (NOAA GHCNh, ADR 0020), one
(site, calendar year) at a time, so runs from before live BoM capture get ground truth.
"""

import asyncio
import logging
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

from rwi.capture.sites import CaptureSite
from rwi.core.errors import CapabilityNotSupportedError, ProviderError, ProviderUnavailableError
from rwi.core.timebase import TimeWindow, ensure_utc, utc_now
from rwi.providers.base import floor_hour
from rwi.providers.ghcnh import NoReportsError
from rwi.providers.openmeteo import SINGLE_RUN_FIRST_INIT

log = logging.getLogger(__name__)

Sleep = Callable[[float], Awaitable[None]]

DEFAULT_RUN_HOURS: tuple[int, ...] = (0, 6, 12, 18)
"""ECMWF IFS HRES main and short-cutoff runs."""
_PROGRESS_EVERY = 25


class IncompleteBackfillError(ProviderUnavailableError):
    """Some (run, site) pairs are still missing; what was written stays in the archive."""

    def __init__(self, failures: list[str], *, total: int, aborted: bool) -> None:
        self.failures = failures
        self.total = total
        self.aborted = aborted
        head = "; ".join(failures[:5]) + (" ..." if len(failures) > 5 else "")
        why = "stopped after consecutive failures" if aborted else "finished with gaps"
        super().__init__(
            f"backfill {why}: {len(failures)} of {total} items missing ({head}). "
            "Rerun the same command to resume; archived runs are kept."
        )


@dataclass
class BackfillReport:
    """What one backfill pass did (counts of (run, site) items and archive rows)."""

    total: int = 0
    fetched: int = 0
    skipped: int = 0
    rows_written: int = 0
    failures: list[str] = field(default_factory=list)


def run_inits(start: datetime, end: datetime, hours: Sequence[int]) -> list[datetime]:
    """Run init times in ``[start, end]`` (UTC) whose hour is in ``hours``, oldest first."""
    if not hours or any(h not in DEFAULT_RUN_HOURS for h in hours):
        raise ValueError(f"run hours must be a non-empty subset of {DEFAULT_RUN_HOURS}")
    start = ensure_utc(start)
    first = floor_hour(start)
    if first < start:
        first += timedelta(hours=1)
    first = max(first, SINGLE_RUN_FIRST_INIT)
    last = ensure_utc(end)
    out: list[datetime] = []
    t = first
    while t <= last:
        if t.hour in hours:
            out.append(t)
        t += timedelta(hours=1)
    return out


def checkpoint_path(parts_dir: Path, model: str, run_init: datetime, site_id: str) -> Path:
    """Checkpoint file that marks one (model, run, site) as archived."""
    return parts_dir / model / f"{run_init:%Y%m%dT%H}Z" / f"{site_id}.done"


async def _fetch_with_retry(
    provider: Any,
    site: CaptureSite,
    run_init: datetime,
    variables: Sequence[str],
    *,
    model: str,
    forecast_hours: int,
    attempts: int,
    backoff_s: float,
    sleep: Sleep,
) -> Any:
    """One frozen run at one site, retrying provider errors with exponential backoff."""
    for attempt in range(1, attempts + 1):
        try:
            return await provider.fetch_single_run(
                site.point, run_init, variables, models=model, forecast_hours=forecast_hours
            )
        except CapabilityNotSupportedError:
            raise
        except ProviderError as exc:
            if attempt == attempts:
                raise
            wait = backoff_s * 2 ** (attempt - 1)
            log.warning(
                "%s %s: attempt %d/%d failed (%s); retrying in %.0f s",
                f"{run_init:%Y-%m-%dT%HZ}",
                site.id,
                attempt,
                attempts,
                exc,
                wait,
            )
            await sleep(wait)
    raise AssertionError("unreachable")  # pragma: no cover


async def backfill_single_runs(
    provider: Any,
    archive: Any,
    *,
    sites: Sequence[CaptureSite],
    runs: Sequence[datetime],
    variables: Sequence[str],
    model: str,
    forecast_hours: int,
    parts_dir: Path,
    delay_s: float = 1.0,
    attempts: int = 5,
    backoff_s: float = 30.0,
    max_consecutive_failures: int = 3,
    sleep: Sleep = asyncio.sleep,
) -> BackfillReport:
    """Archive every (run, site) not yet checkpointed; return what was done.

    Raises `IncompleteBackfillError` if any item is still missing at the end, or early
    after ``max_consecutive_failures`` failures in a row (provider down or quota spent).
    Values are model output with provenance dataset ``single-run``; nothing here labels
    them as observations.
    """
    if delay_s < 0.0:
        raise ValueError(f"delay_s must be >= 0, got {delay_s!r}")
    if attempts < 1:
        raise ValueError(f"attempts must be >= 1, got {attempts!r}")
    if backoff_s < 0.0:
        raise ValueError(f"backoff_s must be >= 0, got {backoff_s!r}")
    if max_consecutive_failures < 1:
        raise ValueError(
            f"max_consecutive_failures must be >= 1, got {max_consecutive_failures!r}"
        )

    report = BackfillReport(total=len(runs) * len(sites))
    consecutive = 0
    done = 0
    for run_init in runs:
        for site in sites:
            done += 1
            mark = checkpoint_path(parts_dir, model, run_init, site.id)
            if mark.exists():
                report.skipped += 1
            else:
                label = f"{run_init:%Y-%m-%dT%HZ} {site.id}"
                try:
                    series = await _fetch_with_retry(
                        provider,
                        site,
                        run_init,
                        variables,
                        model=model,
                        forecast_hours=forecast_hours,
                        attempts=attempts,
                        backoff_s=backoff_s,
                        sleep=sleep,
                    )
                    rows = archive.record_series(series)
                except CapabilityNotSupportedError:
                    raise
                except ProviderError as exc:
                    report.failures.append(f"{label}: {exc}")
                    log.error("%s: giving up (%s)", label, exc)
                    consecutive += 1
                    if consecutive >= max_consecutive_failures:
                        raise IncompleteBackfillError(
                            report.failures, total=report.total, aborted=True
                        ) from exc
                    continue
                consecutive = 0
                report.fetched += 1
                report.rows_written += rows
                mark.parent.mkdir(parents=True, exist_ok=True)
                mark.touch()
                if delay_s:
                    await sleep(delay_s)
            if done % _PROGRESS_EVERY == 0 or done == report.total:
                log.info(
                    "%d/%d run-sites (%d fetched, %d already done, %d failed, %d rows written)",
                    done,
                    report.total,
                    report.fetched,
                    report.skipped,
                    len(report.failures),
                    report.rows_written,
                )
    if report.failures:
        raise IncompleteBackfillError(report.failures, total=report.total, aborted=False)
    return report


# --------------------------------------------------------------------------
# station observations (ADR 0020)


@dataclass
class ObservationBackfillReport:
    """What one observation backfill pass did (counts of (site, year) items and rows)."""

    total: int = 0
    fetched: int = 0
    skipped: int = 0
    empty: int = 0
    rows_written: int = 0
    failures: list[str] = field(default_factory=list)


def observation_checkpoint_path(parts_dir: Path, provider: str, year: int, site_id: str) -> Path:
    """Checkpoint file that marks one finished (provider, year, site) as archived."""
    return parts_dir / provider / str(year) / f"{site_id}.done"


def year_windows(start: datetime, end: datetime) -> list[tuple[int, datetime, datetime]]:
    """(year, first, last) per calendar year that ``[start, end]`` touches, both inclusive."""
    start, end = ensure_utc(start), ensure_utc(end)
    if end < start:
        raise ValueError(f"end {end.isoformat()} is before start {start.isoformat()}")
    out: list[tuple[int, datetime, datetime]] = []
    for year in range(start.year, end.year + 1):
        first = start.replace(year=year, month=1, day=1, hour=0, minute=0, second=0, microsecond=0)
        last = first.replace(year=year + 1) - timedelta(seconds=1)
        out.append((year, max(start, first), min(end, last)))
    return out


async def _observations_with_retry(
    provider: Any,
    site: CaptureSite,
    window: TimeWindow,
    variables: Sequence[str],
    *,
    attempts: int,
    backoff_s: float,
    sleep: Sleep,
) -> Any:
    """Observations at one site for one window, retrying transient provider errors."""
    for attempt in range(1, attempts + 1):
        try:
            return await provider.fetch_observations(site.point, window, variables)
        except (CapabilityNotSupportedError, NoReportsError):
            raise
        except ProviderError as exc:
            if attempt == attempts:
                raise
            wait = backoff_s * 2 ** (attempt - 1)
            log.warning(
                "%s %s: attempt %d/%d failed (%s); retrying in %.0f s",
                f"{window.start_utc:%Y}",
                site.id,
                attempt,
                attempts,
                exc,
                wait,
            )
            await sleep(wait)
    raise AssertionError("unreachable")  # pragma: no cover


async def backfill_observations(
    provider: Any,
    archive: Any,
    *,
    sites: Sequence[CaptureSite],
    start: datetime,
    end: datetime,
    variables: Sequence[str],
    parts_dir: Path,
    delay_s: float = 1.0,
    attempts: int = 5,
    backoff_s: float = 30.0,
    max_consecutive_failures: int = 3,
    sleep: Sleep = asyncio.sleep,
    now: datetime | None = None,
) -> ObservationBackfillReport:
    """Archive station observations per (site, year) in ``[start, end]``; return what was done.

    A (site, year) is checkpointed only when the whole year was requested and has ended, so
    the current year and partial ranges are fetched again next time (the archive keeps no
    duplicates). A station-year with no reports is counted as ``empty``, not as a failure.
    Raises `IncompleteBackfillError` like `backfill_single_runs`. The provider labels every
    value an observation; this function only moves its series into the archive.
    """
    if delay_s < 0.0:
        raise ValueError(f"delay_s must be >= 0, got {delay_s!r}")
    if attempts < 1:
        raise ValueError(f"attempts must be >= 1, got {attempts!r}")
    if backoff_s < 0.0:
        raise ValueError(f"backoff_s must be >= 0, got {backoff_s!r}")
    if max_consecutive_failures < 1:
        raise ValueError(
            f"max_consecutive_failures must be >= 1, got {max_consecutive_failures!r}"
        )
    today = ensure_utc(now) if now is not None else utc_now()
    windows = year_windows(start, end)
    name = str(getattr(provider, "name", "observations"))
    report = ObservationBackfillReport(total=len(windows) * len(sites))
    consecutive = 0
    done = 0
    for year, first, last in windows:
        year_first = first.replace(month=1, day=1, hour=0, minute=0, second=0, microsecond=0)
        year_last = year_first.replace(year=year + 1) - timedelta(seconds=1)
        whole_year = first == year_first and last == year_last and year < today.year
        window = TimeWindow(start_utc=first, end_utc=last)
        for site in sites:
            done += 1
            mark = observation_checkpoint_path(parts_dir, name, year, site.id)
            if mark.exists():
                report.skipped += 1
            else:
                label = f"{year} {site.id}"
                rows = 0
                try:
                    series = await _observations_with_retry(
                        provider,
                        site,
                        window,
                        variables,
                        attempts=attempts,
                        backoff_s=backoff_s,
                        sleep=sleep,
                    )
                    rows = archive.record_series(series)
                except CapabilityNotSupportedError:
                    raise
                except NoReportsError as exc:
                    log.info("%s: no reports (%s)", label, exc)
                    report.empty += 1
                except ProviderError as exc:
                    report.failures.append(f"{label}: {exc}")
                    log.error("%s: giving up (%s)", label, exc)
                    consecutive += 1
                    if consecutive >= max_consecutive_failures:
                        raise IncompleteBackfillError(
                            report.failures, total=report.total, aborted=True
                        ) from exc
                    continue
                else:
                    report.fetched += 1
                    report.rows_written += rows
                consecutive = 0
                if whole_year:
                    mark.parent.mkdir(parents=True, exist_ok=True)
                    mark.touch()
                if delay_s:
                    await sleep(delay_s)
            if done % _PROGRESS_EVERY == 0 or done == report.total:
                log.info(
                    "%d/%d site-years (%d fetched, %d empty, %d already done, %d failed, "
                    "%d rows written)",
                    done,
                    report.total,
                    report.fetched,
                    report.empty,
                    report.skipped,
                    len(report.failures),
                    report.rows_written,
                )
    if report.failures:
        raise IncompleteBackfillError(report.failures, total=report.total, aborted=False)
    return report
