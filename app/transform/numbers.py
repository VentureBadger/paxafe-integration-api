import math
import re
from dataclasses import dataclass
from decimal import ROUND_HALF_UP, Decimal, localcontext
from typing import Any, Literal

NUMERIC_STRING = re.compile(r"\s*[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?\s*", re.ASCII)
MAX_NUMERIC_STRING_LENGTH = 64

Number = int | float


def round_half_away(value: float, dp: int) -> float:
    if not math.isfinite(value):
        return value
    # Decimal of the shortest repr avoids float artefacts (1.005 stays 1.005) and rounds -0.5625 to -0.563 as PAXAFE expects.
    with localcontext() as ctx:
        ctx.prec = 400
        exact = Decimal(repr(float(value)))
        step = Decimal(1).scaleb(-dp)
        rounded = float(exact.quantize(step, rounding=ROUND_HALF_UP))
    if rounded == 0:
        return 0.0
    return rounded


def round_or_none(value: float | None, dp: int) -> float | None:
    if value is None:
        return None
    return round_half_away(value, dp)


def round_int(value: float | None) -> int | None:
    if value is None:
        return None
    rounded = round_half_away(value, 0)
    return int(rounded)


@dataclass(frozen=True)
class Coerced:
    kind: Literal["number", "coerced", "absent", "invalid"]
    value: Number | None = None


def is_finite_number(value: Any) -> bool:
    if isinstance(value, bool) or not isinstance(value, int | float):
        return False
    try:
        return math.isfinite(value)
    except OverflowError:
        return False


def coerce_number(value: Any) -> Coerced:
    if value is None:
        return Coerced("absent")
    if isinstance(value, bool):
        return Coerced("invalid")
    if isinstance(value, int | float):
        if is_finite_number(value):
            return Coerced("number", value)
        return Coerced("invalid")
    if not isinstance(value, str) or len(value) > MAX_NUMERIC_STRING_LENGTH:
        return Coerced("invalid")
    if not NUMERIC_STRING.fullmatch(value):
        return Coerced("invalid")

    parsed = float(value)
    if not math.isfinite(parsed):
        return Coerced("invalid")
    if parsed.is_integer() and abs(parsed) < 2**53:
        return Coerced("coerced", int(parsed))
    return Coerced("coerced", parsed)


def is_safe_integer(value: Number) -> bool:
    return abs(value) <= 2**53 - 1 and float(value).is_integer()


def fmt(value: Any) -> str:
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value)
