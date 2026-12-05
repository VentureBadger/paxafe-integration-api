import re
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta, timezone
from typing import Any

from .numbers import Number, coerce_number, fmt
from .types import Issue, IssueCode, Json, Scope

# Firmware reports a missing or faulty probe as int16 min/max, sometimes scaled by 1/10 or 1/100.
# They get their own issue code: "no reading" is a different fact from "implausible reading".
SENSOR_SENTINELS = {-32768, -32767, 32767, -3276.8, -3276.7, 3276.7, -327.68, -327.67, 327.67}


@dataclass(frozen=True)
class Range:
    min: float
    max: float


# Low enough for liquid-nitrogen dry shippers (about -196 °C).
TEMPERATURE_RANGE_C = Range(-200, 100)
HUMIDITY_RANGE = Range(0, 100)
LUX_RANGE = Range(0, 200_000)
BATTERY_RANGE = Range(0, 100)
ACCURACY_RANGE_M = Range(0, 100_000)
UNIT_MISMATCH_TOLERANCE_C = 0.5

EPOCH = datetime(1970, 1, 1, tzinfo=UTC)
EARLIEST_VALID_MS = 1_262_304_000_000
MAX_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000
ISO_WITH_OFFSET = re.compile(
    r"(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:(Z)|([+-])(\d{2}):?(\d{2}))", re.ASCII
)


def to_datetime(ms: int) -> datetime:
    return EPOCH + timedelta(milliseconds=ms)


def to_ms(dt: datetime) -> int:
    return (dt - EPOCH) // timedelta(milliseconds=1)


def iso(ms: int) -> str:
    try:
        return to_datetime(ms).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    except OverflowError:
        return f"{ms} ms since 1970"


class IssueCollector:
    def __init__(self) -> None:
        self.issues: list[Issue] = []

    def error(self, scope: Scope, code: IssueCode, field: str, message: str, value: Any = None) -> None:
        self.issues.append(Issue(code, "error", scope, field, message, value))

    def warn(self, scope: Scope, code: IssueCode, field: str, message: str, value: Any = None) -> None:
        self.issues.append(Issue(code, "warning", scope, field, message, value))

    def has_error(self, scope: Scope) -> bool:
        return any(i.severity == "error" and i.scope == scope for i in self.issues)

    def tag_since(self, start: int, reading_index: int) -> None:
        for issue in self.issues[start:]:
            issue.reading_index = reading_index


def obj(parent: Json | None, key: str, path: str, scope: Scope, c: IssueCollector) -> Json | None:
    v = parent.get(key) if parent else None
    if v is None:
        return None
    if isinstance(v, dict):
        return v
    c.warn(scope, "INVALID_TYPE", path, f"{path} should be an object; ignored", v)
    return None


def to_number(value: Any, path: str, scope: Scope, c: IssueCollector) -> Number | None:
    r = coerce_number(value)
    if r.kind == "coerced":
        c.warn(scope, "NUMERIC_STRING_COERCED", path, f"{path} was sent as a string; parsed as a number", value)
    elif r.kind == "invalid":
        c.warn(scope, "INVALID_TYPE", path, f"{path} is not a finite number; dropped", value)
    return r.value


def num(parent: Json | None, key: str, path: str, scope: Scope, c: IssueCollector) -> Number | None:
    return to_number(parent.get(key), path, scope, c) if parent else None


def string(parent: Json | None, key: str) -> str | None:
    v = parent.get(key) if parent else None
    if not isinstance(v, str):
        return None
    return v.strip() or None


def boolean(parent: Json | None, key: str) -> bool | None:
    v = parent.get(key) if parent else None
    return v if isinstance(v, bool) else None


def is_sentinel(value: Number | None, path: str, scope: Scope, c: IssueCollector) -> bool:
    if value is None or value not in SENSOR_SENTINELS:
        return False
    c.warn(
        scope,
        "SENSOR_SENTINEL_VALUE",
        path,
        f'{path}={fmt(value)} is a device "no reading" marker; stored as null',
        value,
    )
    return True


def in_range(value: Number | None, rng: Range, path: str, scope: Scope, c: IssueCollector) -> Number | None:
    if value is None:
        return None
    if rng.min <= value <= rng.max:
        return value
    c.warn(
        scope,
        "VALUE_OUT_OF_RANGE",
        path,
        f"{path}={fmt(value)} is outside [{fmt(rng.min)}, {fmt(rng.max)}]; stored as null",
        value,
    )
    return None


def measurement(value: Number | None, rng: Range, path: str, scope: Scope, c: IssueCollector) -> Number | None:
    return None if is_sentinel(value, path, scope, c) else in_range(value, rng, path, scope, c)


def temperature_c(block: Json | None, path: str, scope: Scope, c: IssueCollector) -> Number | None:
    if not block:
        return None
    raw_c = num(block, "Celsius", f"{path}.Celsius", scope, c)
    raw_f = num(block, "Fahrenheit", f"{path}.Fahrenheit", scope, c)
    celsius = measurement(raw_c, TEMPERATURE_RANGE_C, f"{path}.Celsius", scope, c)
    from_f = (raw_f - 32) * 5 / 9 if raw_f is not None and raw_f not in SENSOR_SENTINELS else None

    if celsius is not None:
        if from_f is not None and abs(from_f - celsius) > UNIT_MISMATCH_TOLERANCE_C:
            c.warn(
                scope,
                "TEMPERATURE_UNIT_MISMATCH",
                path,
                f"{path} Celsius ({fmt(raw_c)}) and Fahrenheit ({fmt(raw_f)}) disagree; Celsius kept",
            )
        return celsius
    if raw_c is not None or from_f is None:
        return None
    derived = in_range(from_f, TEMPERATURE_RANGE_C, f"{path}.Fahrenheit", scope, c)
    if derived is not None:
        c.warn(scope, "TEMPERATURE_DERIVED_FROM_FAHRENHEIT", path, f"{path}.Celsius missing; converted from Fahrenheit")
    return derived


def valid_coordinates(lat: Number | None, lon: Number | None, path: str, c: IssueCollector) -> bool:
    if lat is None or lon is None:
        c.error(
            "location", "MISSING_LOCATION", path, "Latitude and longitude are required; no location record produced"
        )
        return False
    if not (-90 <= lat <= 90 and -180 <= lon <= 180):
        message = f"Coordinates ({fmt(lat)}, {fmt(lon)}) are out of range; no location record produced"
        c.error("location", "INVALID_COORDINATES", path, message, {"latitude": lat, "longitude": lon})
        return False
    if lat == 0 and lon == 0:
        c.error(
            "location",
            "NULL_ISLAND_COORDINATES",
            path,
            "Coordinates (0, 0) indicate a failed fix; no location record produced",
        )
        return False
    return True


def plausible_time(ms: int, now: int, path: str, scope: Scope, c: IssueCollector) -> bool:
    if ms < EARLIEST_VALID_MS:
        c.error(scope, "TIMESTAMP_TOO_OLD", path, f"{iso(ms)} predates 2010", ms)
        return False
    if ms > now + MAX_FUTURE_SKEW_MS:
        c.error(scope, "TIMESTAMP_IN_FUTURE", path, f"{iso(ms)} is more than 24h in the future", ms)
        return False
    return True


def parse_iso_with_offset(value: Any) -> int | None:
    if not isinstance(value, str):
        return None
    m = ISO_WITH_OFFSET.fullmatch(value.strip())
    if not m:
        return None
    y, mo, d, h, mi, s, frac, zulu, sign, off_h, off_m = m.groups()
    try:
        offset = timedelta(0) if zulu else (1 if sign == "+" else -1) * timedelta(hours=int(off_h), minutes=int(off_m))
        dt = datetime(int(y), int(mo), int(d), int(h), int(mi), int(s or 0), tzinfo=timezone(offset))
        ms = to_ms(dt)
    except (ValueError, OverflowError):
        return None
    return ms + int((frac or "0")[:3].ljust(3, "0"))


def accuracy_category(meters: Number | None) -> str | None:
    if meters is None:
        return None
    if meters <= 100:
        return "High"
    return "Medium" if meters <= 1000 else "Low"
