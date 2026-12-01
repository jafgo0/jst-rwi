"""Backfill archived ECMWF IFS HRES runs along the route (ADR 0019).

Calls a live provider: one Open-Meteo Single Runs request per run per capture site.
Run it by hand, not from tests or CI.

Usage:
    uv run python -I scripts/backfill_ifs_runs.py [--start 2026-11-02] [--end ...]

Resumable. Every (run, site) written to the archive leaves a checkpoint under
``--parts-dir`` and is skipped next time, so an interrupted or failed backfill is
continued by running the same command again. An item is retried ``--attempts`` times
with exponential backoff from ``--backoff-s``; one that still fails is listed and the
backfill carries on, unless ``--max-consecutive-failures`` fail in a row (provider down
or quota spent), which stops it early. Exits with status 2 if anything is missing.

The default start is the first day of BoM observations in the archive: earlier runs
have nothing to be paired against yet (ADR 0019).
"""

import argparse
import asyncio
import logging
import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from rwi.archive.store import FROZEN_RUN_AVAILABLE_AFTER_S, open_archive
from rwi.capture.backfill import (
    DEFAULT_RUN_HOURS,
    IncompleteBackfillError,
    backfill_single_runs,
    run_inits,
)
from rwi.capture.sites import sites_from_ids
from rwi.capture.worker import CAPTURE_VARIABLES
from rwi.config import get_settings
from rwi.providers.openmeteo import MAX_SINGLE_RUN_HOURS, OpenMeteoProvider


def _utc(text: str) -> datetime:
    when = datetime.fromisoformat(text)
    return when.replace(tzinfo=UTC) if when.tzinfo is None else when.astimezone(UTC)


def _args() -> argparse.Namespace:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--start", type=_utc, default=_utc("2026-11-02"), help="first run (UTC)")
    ap.add_argument(
        "--end",
        type=_utc,
        default=None,
        help="last run (UTC; default: now minus the 12 h frozen-run availability delay)",
    )
    ap.add_argument(
        "--run-hours",
        default=",".join(str(h) for h in DEFAULT_RUN_HOURS),
        help="init hours to fetch, comma-separated",
    )
    ap.add_argument("--sites", nargs="*", default=None, help="capture site ids (default: all)")
    ap.add_argument(
        "--model",
        default="ecmwf_ifs",
        help="ecmwf_ifs (9 km, documented from 2024-03-14) or ecmwf_ifs025",
    )
    ap.add_argument(
        "--forecast-hours",
        type=int,
        default=240,
        help=f"lead hours per run, 1..{MAX_SINGLE_RUN_HOURS}",
    )
    ap.add_argument("--delay-s", type=float, default=1.0, help="pause between requests")
    ap.add_argument("--attempts", type=int, default=5, help="tries per run-site")
    ap.add_argument(
        "--backoff-s", type=float, default=30.0, help="first retry wait; doubles each try"
    )
    ap.add_argument("--max-consecutive-failures", type=int, default=3)
    ap.add_argument(
        "--parts-dir",
        type=Path,
        default=None,
        help="checkpoint directory (default <RWI_CACHE_DIR>/backfill-single-runs)",
    )
    return ap.parse_args()


async def _main(args: argparse.Namespace) -> str:
    settings = get_settings()
    end = args.end or datetime.now(UTC) - timedelta(seconds=FROZEN_RUN_AVAILABLE_AFTER_S)
    hours = [int(h) for h in args.run_hours.split(",") if h.strip()]
    runs = run_inits(args.start, end, hours)
    sites = sites_from_ids(args.sites)
    parts_dir = args.parts_dir or settings.cache_dir / "backfill-single-runs"
    logging.info(
        "%d runs (%s .. %s) x %d sites = %d requests",
        len(runs),
        f"{runs[0]:%Y-%m-%dT%HZ}" if runs else "-",
        f"{runs[-1]:%Y-%m-%dT%HZ}" if runs else "-",
        len(sites),
        len(runs) * len(sites),
    )
    archive = open_archive(settings)
    try:
        async with OpenMeteoProvider(settings) as provider:
            report = await backfill_single_runs(
                provider,
                archive,
                sites=sites,
                runs=runs,
                variables=CAPTURE_VARIABLES,
                model=args.model,
                forecast_hours=args.forecast_hours,
                parts_dir=parts_dir,
                delay_s=args.delay_s,
                attempts=args.attempts,
                backoff_s=args.backoff_s,
                max_consecutive_failures=args.max_consecutive_failures,
            )
    finally:
        archive.close()
    return (
        f"done: {report.fetched} run-sites fetched, {report.skipped} already done, "
        f"{report.rows_written} value rows written to {settings.archive_path}"
    )


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    try:
        print(asyncio.run(_main(_args())))
    except IncompleteBackfillError as exc:
        print(exc, file=sys.stderr)
        sys.exit(2)
