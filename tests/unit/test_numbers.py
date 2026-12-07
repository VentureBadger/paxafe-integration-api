import math

import pytest

from app.transform.numbers import coerce_number, round_half_away


@pytest.mark.parametrize(
    ("value", "dp", "expected"),
    [
        (-0.5625, 3, -0.563),
        (-0.4375, 3, -0.438),
        (0.6875, 3, 0.688),
        (0.9901862198596787, 3, 0.99),
        (10.078125, 2, 10.08),
        (4.625, 2, 4.63),
        (6.125, 2, 6.13),
        (1.005, 2, 1.01),
        (38.70000076293945, 1, 38.7),
        (-100, 2, -100),
        (0, 3, 0),
        (2.5, 0, 3),
        (1e-7, 3, 0),
        (1.5e21, 2, 1.5e21),
    ],
)
def test_rounds_half_away_from_zero(value, dp, expected):
    assert round_half_away(value, dp) == expected


def test_never_returns_negative_zero():
    assert math.copysign(1, round_half_away(-0.0001, 2)) == 1


def test_coerce_number():
    assert coerce_number(-18.5).value == -18.5
    assert [coerce_number(s).value for s in ("10.5", " -100 ", "1e3")] == [10.5, -100, 1000]
    assert coerce_number("10.5").kind == "coerced"
    assert coerce_number(None).kind == "absent"


@pytest.mark.parametrize("value", ["abc", "", "10,5", True, {}, math.nan, math.inf, "1e400", "١٢", 10**400])
def test_coerce_number_rejects(value):
    assert coerce_number(value).kind == "invalid"
