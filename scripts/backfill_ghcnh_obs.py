"""Backfill NOAA GHCNh station observations along the route (ADR 0020).

Calls a live provider: one NCEI station-year PSV file per capture site per calendar
year. Run it by hand, not from tests or CI.

Usage:
    uv run python -I scripts/backfill_ghcnh_obs.py [--start 2024-03-14] [--end ...]

Resumable. A (site, year) is checkpointed under ``--parts-dir`` once a whole, finished
calendar year is archived, and skipped next time; the current year and a partial first
year are fetched again on every run (the archive keeps no duplicates). A station-year
NCEI has no file for is counted as empty, not as a failure. Other errors are retried
``--attempts`` times with exponential backoff from ``--backoff-s``; an item that still
fails is listed and the backfill carries on, unless ``--max-consecutive-failures`` fail
in a row, which stops it early. Exits with status 2 if anything is missing.

The default start is the first IFS HRES run the Single Runs API documents (2024-03-14),
so every backfilled run has station truth to be paired against.
"""

import argparse
import asyncio
import logging
import sys
from datetime import UTC, datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from rwi.archive.store import open_archive
from rwi.capture.backfill import IncompleteBackfillError, backfill_observations
from rwi.capture.sites import sites_from_ids
from rwi.capture.worker import CAPTURE_VARIABLES
from rwi.config import get_settings
from rwi.providers.ghcnh import SUPPORTED_VARIABLES, GhcnhProvider

DEFAULT_VARIABLES = tuple(v for v in CAPTURE_VARIABLES if v in SUPPORTED_VARIABLES)


def _utc(text: str) -> datetime:
    when = datetime.fromisoformat(text)
    return when.replace(tzinfo=UTC) if when.tzinfo is None else when.astimezone(UTC)


def _args() -> argparse.Namespace:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--start", type=_utc, default=_utc("2024-03-14"), help="first time (UTC)")
    ap.add_argument("--end", type=_utc, default=None, help="last time (UTC; default: now)")
    ap.add_argument("--sites", nargs="*", default=None, help="capture site ids (default: all)")
    ap.add_argument(
        "--variables",
        nargs="*",
        default=list(DEFAULT_VARIABLES),
        help=f"canonical variables (default: {' '.join(DEFAULT_VARIABLES)})",
    )
    ap.add_argument("--delay-s", type=float, default=1.0, help="pause between requests")
    ap.add_argument("--attempts", type=int, default=5, help="tries per site-year")
    ap.add_argument(
        "--backoff-s", type=float, default=30.0, help="first retry wait; doubles each try"
    )
    ap.add_argument("--max-consecutive-failures", type=int, default=3)
    ap.add_argument(
        "--parts-dir",
        type=Path,
        default=None,
        help="checkpoint directory (default <RWI_CACHE_DIR>/backfill-observations)",
    )
    return ap.parse_args()


async def _main(args: argparse.Namespace) -> str:
    settings = get_settings()
    end = args.end or datetime.now(UTC)
    sites = sites_from_ids(args.sites)
    parts_dir = args.parts_dir or settings.cache_dir / "backfill-observations"
    logging.info(
        "%s .. %s x %d sites, variables %s",
        f"{args.start:%Y-%m-%d}",
        f"{end:%Y-%m-%d}",
        len(sites),
        ",".join(args.variables),
    )
    archive = open_archive(settings)
    try:
        async with GhcnhProvider(settings) as provider:
            report = await backfill_observations(
                provider,
                archive,
                sites=sites,
                start=args.start,
                end=end,
                variables=args.variables,
                parts_dir=parts_dir,
                delay_s=args.delay_s,
                attempts=args.attempts,
                backoff_s=args.backoff_s,
                max_consecutive_failures=args.max_consecutive_failures,
            )
    finally:
        archive.close()
    return (
        f"done: {report.fetched} site-years fetched, {report.empty} without reports, "
        f"{report.skipped} already done, {report.rows_written} value rows written to "
        f"{settings.archive_path}"
    )


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    try:
        print(asyncio.run(_main(_args())))
    except IncompleteBackfillError as exc:
        print(exc, file=sys.stderr)
        sys.exit(2)
