# ADR 0019 — Backfilled single runs: when a downloaded-later run counts as "recorded"

Status: **Accepted** 2026-12-01 (approved by the team lead: "Ja, ADR + backfill").
Date: 2026-12-01
Requirements: #69 Machine Learning, #59 Forecast Verification, #57 Model Bias Correction
Related: ADR 0007 (SQLite forecast archive), ADR 0008 (ML post-processing),
ADR 0017 (ground-truth sources), `docs/science/providers.md`, `docs/science/archive.md`

## Context

* ML post-processing (ADR 0008) and verification learn from forecast/observation pairs.
  The archive pairs a forecast value only when it was recorded strictly before its valid
  time (`retrieved_at_utc < valid_time_utc`). This is the leakage guard. It is what
  stops a forecast fetched after the fact from being scored as a forecast.
* The live capture worker records each run only for the leads 0–48 h. It started on
  2026-11-02 and misses runs: on 2026-12-01 the archive held 19/21/17/**5**
  `ecmwf_ifs025` runs at 00/06/12/18Z.
* Open-Meteo's Single Runs API (`run=` parameter) serves one exact archived run of
  ECMWF IFS HRES from 2024-03-14, out to 15 days. Each such response is a frozen
  snapshot of the run. Under the guard above it would be dropped, because it is
  downloaded long after every valid time it contains.
* BoM ground truth in the archive only starts on 2026-11-02 (ADR 0017). Runs from
  before that date have nothing to be paired against yet.

## Decision

1. **Frozen-run availability rule.** A series whose `dataset` is in
   `FROZEN_RUN_DATASETS` (currently `"single-run"`) and whose `model_init_time_utc` is
   known counts as recorded at
   `min(retrieved_at_utc, model_init_time_utc + FROZEN_RUN_AVAILABLE_AFTER_S)`.
   * `FROZEN_RUN_AVAILABLE_AFTER_S = 12 h`. This is conservative against the measured
     latency of 6.9–9.5 h (`docs/science/providers.md`).
   * The leakage guard and the dropped-value counts use this effective time in SQL.
     A frozen value is therefore paired only if `init + 12 h < valid_time`. Leads of
     12 h or less are never paired from a backfill.
   * Every other dataset keeps the original rule unchanged.
2. **The archive keeps the truth.** `value.retrieved_at_utc` stays the real download
   time. Only the pair's `forecast_recorded_at_utc` carries the effective time, so the
   chronological ML split orders a backfilled run where it would have stood live.
3. **Provider.** `OpenMeteoProvider.fetch_single_run(point, run_init, variables,
   forecast_hours=…)` calls the Single Runs host with `run=<init>`. It records
   `dataset="single-run"` and `model_init_time_utc = run_init`, the exact requested
   run, rather than the Metadata API's "latest run".
   * The Single Runs API returns elevation 0.0 and does no DEM downscaling. The grid
     point is stored with an unknown (`None`) elevation, and the processing string
     says so.
4. **Backfill script.** `scripts/backfill_ifs_runs.py` walks the runs × the capture
   sites. It keeps one checkpoint per (run, site) and resumes with the same command,
   like the climatology build. It writes through `SqliteArchive.record_series`, which
   is idempotent per run.
   * The default start is 2026-11-02, the first BoM day; the floor is 2024-03-14.

## Consequences

* The backfill adds runs the worker missed (especially 18Z), leads of 48–240 h, and
  exact init times.
* **Double counting in the overlap.** A run captured live *and* backfilled yields two
  pairs per valid time and lead, because the two are different series (live:
  `dataset="forecast"` with DEM downscaling; backfill: `dataset="single-run"` without).
  ML's `source_id` is provider + model, so both land in the same training source and n
  is overstated in the overlap. This is acceptable for a first model; deduplicate (prefer
  one dataset per run) before any skill number is reported as final.
* Backfilling before 2026-11-02 stores runs that cannot be paired until a truth source
  with history (e.g. a BoM station archive) is added. It costs API quota for nothing
  today, so the script's default does not do it.
* The contract text of `ForecastObservationPair.forecast_recorded_at_utc` ("when the
  forecast was archived") should be widened to "when the forecast was archived or,
  for a frozen run, became available". That is a contract change and is left to the
  contract owner. The value still precedes `valid_time_utc`, which the validator
  enforces.
