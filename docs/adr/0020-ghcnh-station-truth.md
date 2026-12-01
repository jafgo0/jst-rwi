# ADR 0020 — NOAA GHCNh as historical station truth for ML and verification

Status: **Accepted** 2026-12-01. The team lead asked for "NOAA ISD som provider för
historiska stationsobservationer (temperatur, vind, moln)". GHCNh is used instead, because
ISD has been retired (see Context).
Date: 2026-12-01
Requirements: #69 Machine Learning, #59 Forecast Verification
Related: ADR 0008 (ML post-processing), ADR 0017 (ground-truth sources), ADR 0019 (frozen
single-run backfill), `docs/science/providers.md` §2.5, `docs/science/ml.md` §7b

## Context

* ADR 0019 backfills archived ECMWF IFS HRES runs from 2024-03-14 onwards. In the archive,
  BoM truth starts on 2026-11-02, because the BoM feed only holds the last 72 h. Every run
  from before that date therefore has nothing to be paired against.
* NOAA NCEI's Integrated Surface Database (ISD, "Global Hourly") was retired on
  2026-07-31. Its successor is GHCNh (Global Historical Climatology Network – hourly):
  * one pipe-separated file per station and year;
  * free, with no key;
  * updated daily.
* The Australian GHCNh rows are Bureau of Meteorology SYNOP/METAR reports that NOAA
  redistributes. Each element carries its own QC and measurement codes (documentation
  v1.1.0).
* GHCNh has no irradiance.

## Decision

1. **Provider.** `GhcnhProvider` (`noaa-ghcnh`, dataset `ghcnh-hourly`) returns
   `DataKind.OBSERVATION`.
   * It supports these variables: `temperature_2m`, `dew_point_2m`, `wind_speed_10m`,
     `wind_direction_10m`, `wind_gusts_10m` and `cloud_cover`.
   * Station selection: the nearest of `GHCNH_STATIONS`, within 100 km, or else it raises
     `CapabilityNotSupportedError`.
   * QC rejects a value instead of repairing it. A rejected value is stored as `None`.
   * Cloud cover comes only from the SYNOP total-cover code. METAR layers are discrete and
     overlap, so they are not summed.
   * A missing station-year (HTTP 404), or one with no reports in the window, raises
     `NoReportsError`. It is not retried.
2. **Not in live capture.** The provider is not registered in `providers/registry.py`.
   The data is a day or more old, so it is history and not a live feed. BoM stays the
   live observation source.
3. **Truth priority** (`rwi.ml.targets.TRUTH_PRIORITY`). GHCNh comes after BoM:
   * temperature_2m: on-board, then BoM, then GHCNh;
   * every other station variable: BoM, then GHCNh;
   * ghi: on-board, then BoM. GHCNh is never used, because it has no irradiance.

   The first source in this order wins for each forecast value, and that includes u/v.
   A pair is therefore never counted twice when BoM and GHCNh report the same station.
4. **Target kinds.** The target kind is the set of truth sources that are present,
   joined with `+` in a fixed order: telemetry, bom_observation, ghcnh_observation. The
   new kinds are:
   * `ghcnh_observation`
   * `telemetry+ghcnh_observation`
   * `bom_observation+ghcnh_observation`
   * `telemetry+bom_observation+ghcnh_observation`
5. **Backfill.** `rwi.capture.backfill.backfill_observations` and
   `scripts/backfill_ghcnh_obs.py` archive one window per (site, calendar year).
   * A (site, year) is checkpointed only when the whole year was requested and has
     ended. The current year, and a partial first year, are fetched again on each run.
     The archive deduplicates the rows.
   * An empty station-year counts as `empty`, not as a failure.
   * Other provider errors are handled as in ADR 0019: retry with exponential backoff,
     then list the failure, and abort after N consecutive failures (exit 2).
   * The script calls a live provider, so the team runs it by hand. It is never run from
     tests or CI.
6. **Licence.** NOAA publishes GHCNh without warranty. The Bureau's copyright still
   applies to the Australian reports. They are internal-use truth, under the same terms
   as the BoM feed, and must not be published on a public dashboard.

## Consequences

* Backfilled IFS runs from 2024-03-14 onwards can be paired against station truth for
  temperature, wind and cloud. They cannot be paired for GHI.
* GHI training still needs on-board ML-01 data. MERRA-2 is reanalysis (ANALYSIS), and
  under hard rule 1 it is not truth. Using it as a target would need its own ADR.
* A GHCNh station and the nearest BoM station can be different instruments. Each pair is
  labelled with its provider, so the two can be verified separately.
* Whether each station-year actually has rows is only known after the first real
  backfill. The code does not assume it.
