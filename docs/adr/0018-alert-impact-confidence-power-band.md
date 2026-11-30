# ADR 0018 — Alert impact and confidence; ensemble net-power band along the route

Status: **Accepted** 2026-11-30 (approved by the team lead before phase 4f).
Date: 2026-11-30
Requirements: #123 Solar Forecast Uncertainty, #127 Real-Time Weather Alerts,
#53 Forecast Uncertainty Analysis
Related: ADR 0011 (QuantileBand), ADR 0012 (ensemble front passage), ADR 0003 (pvlib),
`docs/science/pv.md`, `docs/science/providers.md`

## Context

* An `Alert` said *what* and *when* but not *how much* or *how sure*. The Varningar view
  could not tell a 600 W/m² cloud edge from a 120 W/m² one, nor a 3/3 ensemble front from
  a single deterministic threshold crossing.
* The Race view plotted one deterministic power line and said "osäkerhetsband saknas i
  API:t". Requirement #123 asks for an error band on energy decisions.
* The Open-Meteo ensemble pool is weighted by data volume. About 55 ensemble requests
  once exhausted a day's quota, so any ensemble use on a routine view needs a hard budget.

## Decision

1. **`AlertImpact`** (optional on `Alert`): `variable` ∈ {`ghi` → W/m², `net_power` → W},
   signed `value` (negative is a loss), `method`, and full `Provenance`. The kind may not be
   `OBSERVATION` (an impact is a difference or a model output) and `valid_time_utc` is
   required. An irradiance drop computed from an observed series is `DERIVED`.
2. **`AlertConfidence`** (optional on `Alert`): `probability` in [0, 1] or `None`,
   `method`, `sample_size`, `calibrated` (default `False`), `note`.
   * `probability=None` requires a `note` saying why. Deterministic threshold alerts use
     `method="deterministic_threshold"` with no probability: one run has no spread, and
     inventing one would break rule 1 in spirit.
   * `method="ensemble_member_fraction"` requires `sample_size`. Front alerts (ADR 0012)
     report the raw member fraction, `calibrated=False`.
   * Data-integrity and energy alerts carry neither field.
3. **Net-power band** on `GET /api/route/{id}/weather?include_power_band=true`
   (`power_bands: [QuantileBand]`, `power_band_notes`). `QuantileBand` accepts
   `variable="net_power"`, unit `W` (added to `ROUTE_RELATIVE_BAND_UNITS`).
   * At most **4** ensemble calls (`ecmwf_ifs025`, 0.25°), spread evenly along the sampled
     points and de-duplicated per 0.25° cell; each point uses the nearest successful anchor
     by route distance, and the notes state the farthest offset.
   * Member GHI at the point's ETA → P10/P50/P90 (numpy linear, as `rwi.ensemble`) → the
     same decomposition and pvlib chain as the deterministic line, with temperature, wind,
     heading and solar geometry held at the deterministic values.
   * Fewer than 10 members at a point → no band there (P10/P90 would be the extremes).
   * The band is `DataKind.PHYSICAL_MODEL`, `interval_probability=None`, `ml_derived=False`.
   * Opt-in: the default response is unchanged and costs no ensemble calls.

## Consequences

* The product contract grows (new optional fields, new query parameter): version 0.6.0 and
  a regenerated `docs/product/openapi.v0.json`.
* The band shows GHI uncertainty only. Cell temperature and wind-cooling spread are
  ignored, so the band is too narrow in hot, calm conditions.
* The deterministic line and the band come from different runs and grids; the line can
  fall outside the band. The UI must say so, not hide it.
* Raw ensemble spread is usually under-dispersive near the surface. Calibration against
  BSRN/onboard truth (ADR 0017, phase 1 sensors) can later set `interval_probability` in a
  superseding ADR.

## Alternatives considered

* **Percentiles of power per member** (run pvlib 51× per point): exact under the stated
  assumptions but 17× the compute for a band that is monotone in GHI anyway; the
  percentile-of-GHI shortcut gives the same answer while power is monotone in GHI at fixed
  geometry, and the code withholds the band if that ever fails.
* **A fixed ±x % band**: a guessed number presented as uncertainty. Rejected.
* **Ensemble call per sample point** (up to 12): too expensive for the shared quota.
