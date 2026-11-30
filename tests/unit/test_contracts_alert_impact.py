"""AlertImpact / AlertConfidence invariants (ADR 0018)."""

from datetime import UTC, datetime

import pytest
from pydantic import ValidationError

from rwi.contracts import AlertConfidence, AlertImpact
from rwi.core.provenance import DataKind, Provenance

T = datetime(2027, 8, 24, 3, 0, tzinfo=UTC)


def _prov(kind: DataKind = DataKind.FORECAST, **kw: object) -> Provenance:
    base: dict[str, object] = {
        "provider": "open-meteo", "dataset": "forecast", "kind": kind,
        "retrieved_at_utc": T, "valid_time_utc": T,
    }
    base.update(kw)
    return Provenance(**base)  # type: ignore[arg-type]


def test_impact_units_are_fixed_per_variable() -> None:
    AlertImpact(variable="ghi", value=-600.0, unit="W/m2", method="m", provenance=_prov())
    AlertImpact(variable="net_power", value=-250.0, unit="W", method="m", provenance=_prov())
    with pytest.raises(ValidationError, match="must be in"):
        AlertImpact(variable="net_power", value=-0.25, unit="kW", method="m", provenance=_prov())


def test_impact_is_never_an_observation_and_has_a_valid_time() -> None:
    obs = _prov(DataKind.OBSERVATION, observation_time_utc=T)
    with pytest.raises(ValidationError, match=r"never DataKind\.OBSERVATION"):
        AlertImpact(variable="ghi", value=-1.0, unit="W/m2", method="m", provenance=obs)
    derived = _prov(DataKind.DERIVED, valid_time_utc=None)
    with pytest.raises(ValidationError, match="valid_time_utc"):
        AlertImpact(variable="ghi", value=-1.0, unit="W/m2", method="m", provenance=derived)


def test_confidence_without_probability_must_say_why() -> None:
    with pytest.raises(ValidationError, match="note"):
        AlertConfidence(probability=None, method="deterministic_threshold")
    AlertConfidence(probability=None, method="deterministic_threshold", note="one run")


def test_ensemble_fraction_needs_sample_size_and_bounds() -> None:
    with pytest.raises(ValidationError, match="sample_size"):
        AlertConfidence(probability=0.5, method="ensemble_member_fraction")
    with pytest.raises(ValidationError):
        AlertConfidence(probability=1.2, method="x", sample_size=3)
    ok = AlertConfidence(probability=0.5, method="ensemble_member_fraction", sample_size=51)
    assert ok.calibrated is False
