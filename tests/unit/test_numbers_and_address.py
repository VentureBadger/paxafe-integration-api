import math

import pytest

from app.transform.address import parse_formatted_address
from app.transform.numbers import coerce_number, haversine_km, round_half_away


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


def test_haversine():
    assert haversine_km(37.7749, -122.4194, 37.5407, -77.436) == pytest.approx(3925, abs=50)
    assert haversine_km(40, -73, 40, -73) == 0


EMPTY = {"street": None, "locality": None, "state": None, "country": None, "postal_code": None}


def test_full_us_address_leaves_street_null():
    assert parse_formatted_address("114 Hunts Point Market, Bronx, NY 10474, USA") == {
        "street": None,
        "locality": "Bronx",
        "state": "NY",
        "postal_code": "10474",
        "country": "USA",
        "full_address": "114 Hunts Point Market, Bronx, NY 10474, USA",
    }


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        (
            "San Francisco, CA 94102, USA",
            {"locality": "San Francisco", "state": "CA", "postal_code": "94102", "country": "USA"},
        ),
        (
            "Suite 200, 1 Main St, Austin, TX 78701-1234, USA",
            {"locality": "Austin", "state": "TX", "postal_code": "78701-1234"},
        ),
        ("London, UK", {"locality": "London", "country": "UK", "state": None, "postal_code": None}),
        ("Bronx, NY, USA", {"locality": "Bronx", "state": "NY", "postal_code": None}),
        (
            "Chiyoda City, 100-0001, Japan",
            {"locality": "Chiyoda City", "postal_code": "100-0001", "country": "Japan", "state": None},
        ),
        ("Rio, Brazil", {"locality": "Rio", "state": None}),
        ("Bronx, New York 10474, USA", {"locality": None, "state": None, "postal_code": None, "country": "USA"}),
        ("Bronx, NY 10474", {"locality": "Bronx", "state": "NY", "postal_code": "10474", "country": None}),
        ("Mexico City, CDMX, Mexico", {"locality": None, "state": None, "country": "Mexico"}),
        ("Miami, FL, 33101, USA", {"locality": "Miami", "state": "FL", "postal_code": "33101", "country": "USA"}),
        ("Toronto, ON, M5V 3L9, Canada", {"locality": "Toronto", "state": "ON", "postal_code": "M5V 3L9"}),
        ("Sydney NSW 2000, Australia", {"locality": None, "country": "Australia"}),
        ("London EC1A 1BB, UK", {"locality": None, "country": "UK"}),
    ],
)
def test_address_parts(text, expected):
    address = parse_formatted_address(text)
    assert address["street"] is None
    assert {k: address[k] for k in expected} == expected


def test_single_token_is_only_the_full_address():
    assert parse_formatted_address("Somewhere") == EMPTY | {"full_address": "Somewhere"}


def test_blank_input_and_whitespace():
    assert parse_formatted_address(None) is None
    assert parse_formatted_address("   ") is None
    assert parse_formatted_address("  Bronx,   NY 10474 ,USA ")["full_address"] == "Bronx, NY 10474 ,USA"
