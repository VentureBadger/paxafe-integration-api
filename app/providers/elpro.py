import json
import re
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Literal

from app.transform.common import (
    ACCURACY_RANGE_M,
    BATTERY_RANGE,
    HUMIDITY_RANGE,
    LUX_RANGE,
    TEMPERATURE_RANGE_C,
    IssueCollector,
    Range,
    accuracy_category,
    in_range,
    is_sentinel,
    num,
    obj,
    parse_iso_with_offset,
    plausible_time,
    string,
    to_number,
    valid_coordinates,
)
from app.transform.numbers import Number, round_int, round_or_none
from app.transform.types import Json, PxLocation, PxSensor

from .base import (
    NO_DEVICE,
    AdapterContext,
    AdapterResult,
    DeviceIdentity,
    NormalizedReading,
    ProviderAdapter,
    ShipmentInfo,
)

# Illustrative format, not Elpro's real API: see README "Adapters behind one pipeline".

PROVIDER = "Elpro"
DEVICE_TYPE = "Passive"
SERIAL_PATTERN = re.compile(r"[A-Z0-9]{6,24}")
MAX_ROWS = 2000

Status = Literal["accepted", "partial", "rejected"]


TEMPERATURE_UNITS: dict[str, Callable[[Number], Number]] = {
    "C": lambda v: v,
    "F": lambda v: (v - 32) * 5 / 9,
    "K": lambda v: v - 273.15,
}
CONVERTERS: dict[str, dict[str, Callable[[Number], Number]]] = {
    "temperature": TEMPERATURE_UNITS,
    "probe_temperature": TEMPERATURE_UNITS,
    "humidity": {"%RH": lambda v: v, "%": lambda v: v},
    "light": {"LX": lambda v: v, "LUX": lambda v: v},
}
RANGES: dict[str, Range] = {
    "temperature": TEMPERATURE_RANGE_C,
    "probe_temperature": TEMPERATURE_RANGE_C,
    "humidity": HUMIDITY_RANGE,
    "light": LUX_RANGE,
}


@dataclass(frozen=True)
class Channel:
    measurand: str
    column: int
    to_canonical: Callable[[Number], Number]


@dataclass(frozen=True)
class Series:
    start: int
    interval_ms: int
    rows: list[Any]
    width: int


def parse_identity(raw: Json, c: IssueCollector) -> DeviceIdentity:
    serial = (string(raw, "loggerSerial") or "").upper() or None
    valid = serial is not None and SERIAL_PATTERN.fullmatch(serial) is not None
    if not serial:
        c.error("payload", "MISSING_DEVICE_IMEI", "loggerSerial", "loggerSerial is required (it becomes device_imei)")
    elif not valid:
        c.error(
            "payload",
            "INVALID_DEVICE_IMEI",
            "loggerSerial",
            "loggerSerial must be 6-24 alphanumeric characters",
            raw.get("loggerSerial"),
        )
    return DeviceIdentity(device_id=string(raw, "loggerName") or serial, hardware_id=serial if valid else None)


def parse_channels(raw: Json, c: IssueCollector) -> list[Channel]:
    if not isinstance(raw.get("channels"), list):
        c.error("payload", "INVALID_SERIES", "channels", "channels must be an array")
        return []
    channels: list[Channel] = []
    for column, ch in enumerate(raw["channels"]):
        path = f"channels[{column}]"
        measurand = string(ch, "measurand") if isinstance(ch, dict) else None
        unit = (string(ch, "unit") or "").replace("°", "").upper() if isinstance(ch, dict) else ""
        to_canonical = CONVERTERS.get(measurand or "", {}).get(unit)
        if not to_canonical or measurand is None:
            c.warn("sensor", "UNKNOWN_CHANNEL", path, f"Unsupported channel {json.dumps(ch)}; column ignored")
        elif any(existing.measurand == measurand for existing in channels):
            c.warn("sensor", "UNKNOWN_CHANNEL", path, f"Duplicate {measurand} channel; first one used")
        else:
            channels.append(Channel(measurand, column, to_canonical))
    if not any(ch.measurand == "temperature" for ch in channels):
        c.warn("sensor", "MISSING_TEMPERATURE", "channels", "No temperature channel; temperature will be null")
    return channels


def parse_series(raw: Json, c: IssueCollector) -> Series | None:
    series = obj(raw, "series", "series", "payload", c)
    if not series:
        c.error("payload", "INVALID_SERIES", "series", "series is required")
        return None
    start = parse_iso_with_offset(series.get("start"))
    if start is None:
        message = "series.start must be ISO-8601 with an explicit offset (e.g. 2025-02-10T08:00:00+01:00)"
        c.error("payload", "INVALID_TIMESTAMP", "series.start", message, series.get("start"))
    interval = num(series, "intervalSeconds", "series.intervalSeconds", "payload", c)
    if interval is None or not float(interval).is_integer() or interval <= 0:
        c.error(
            "payload",
            "INVALID_SERIES",
            "series.intervalSeconds",
            "intervalSeconds must be a positive integer",
            series.get("intervalSeconds"),
        )
    rows = series.get("values")
    if not isinstance(rows, list) or not 1 <= len(rows) <= MAX_ROWS:
        c.error("payload", "INVALID_SERIES", "series.values", f"series.values must be an array of 1-{MAX_ROWS} rows")
        return None
    if start is None or interval is None or c.has_error("payload"):
        return None
    width = len(raw["channels"]) if isinstance(raw.get("channels"), list) else 0
    return Series(start, int(interval) * 1000, rows, width)


def parse_row(
    row: Any, i: int, series: Series, channels: list[Channel], now: int, c: IssueCollector
) -> tuple[int, Json] | None:
    path = f"series.values[{i}]"
    timestamp = series.start + i * series.interval_ms
    if not isinstance(row, list) or len(row) != series.width:
        c.error("sensor", "INVALID_SERIES", path, f"Row {i} must have one value per channel; row dropped")
        return None
    if not plausible_time(timestamp, now, path, "sensor", c):
        return None
    values: Json = {}
    for ch in channels:
        cell_path = f"{path}[{ch.column}]"
        cell = to_number(row[ch.column], cell_path, "sensor", c)
        if cell is None or is_sentinel(cell, cell_path, "sensor", c):
            values[ch.measurand] = None
        else:
            values[ch.measurand] = in_range(ch.to_canonical(cell), RANGES[ch.measurand], cell_path, "sensor", c)
    return timestamp, values


def upload_fix(raw: Json, device: DeviceIdentity, now: int, c: IssueCollector) -> PxLocation | None:
    loc = obj(raw, "uploadLocation", "uploadLocation", "location", c)
    if not loc:
        return None
    uploaded_at = parse_iso_with_offset(raw.get("uploadedAt"))
    if uploaded_at is None:
        message = "uploadLocation present but uploadedAt is missing or has no offset; location dropped"
        c.error("location", "INVALID_TIMESTAMP", "uploadedAt", message)
        return None
    if not plausible_time(uploaded_at, now, "uploadedAt", "location", c):
        return None
    lat = num(loc, "lat", "uploadLocation.lat", "location", c)
    lon = num(loc, "lon", "uploadLocation.lon", "location", c)
    if not valid_coordinates(lat, lon, "uploadLocation", c):
        return None
    assert lat is not None and lon is not None and device.device_id and device.hardware_id

    accuracy = round_int(
        in_range(
            num(loc, "accuracyM", "uploadLocation.accuracyM", "location", c),
            ACCURACY_RANGE_M,
            "uploadLocation.accuracyM",
            "location",
            c,
        )
    )
    battery = round_int(
        in_range(num(raw, "battery", "battery", "location", c), BATTERY_RANGE, "battery", "location", c)
    )
    source = string(loc, "source")
    return PxLocation(
        device_id=device.device_id,
        device_imei=device.hardware_id,
        timestamp=uploaded_at,
        provider=PROVIDER,
        type=DEVICE_TYPE,
        latitude=lat,
        longitude=lon,
        altitude=None,
        location_accuracy=accuracy,
        location_accuracy_category=accuracy_category(accuracy),
        location_source="Gateway" if source == "gateway" else source,
        address=None,
        battery_level=battery,
        cellular_dbm=None,
        cellular_network_type=None,
        cellular_operator=None,
        wifi_access_points=None,
    )


def transform_elpro(raw: Any, ctx: AdapterContext) -> AdapterResult:
    c = IssueCollector()
    if not isinstance(raw, dict):
        c.error("payload", "INVALID_PAYLOAD", "$", "Payload must be a JSON object")
        return AdapterResult("rejected", NO_DEVICE, None, [], c.issues)

    device = parse_identity(raw, c)
    channels = parse_channels(raw, c)
    series = parse_series(raw, c)
    if not series or not device.hardware_id or c.has_error("payload"):
        return AdapterResult("rejected", device, None, [], c.issues)
    assert device.device_id

    readings: list[NormalizedReading] = []
    for i, row in enumerate(series.rows):
        before = len(c.issues)
        parsed = parse_row(row, i, series, channels, ctx.now, c)
        c.tag_since(before, i)
        if not parsed:
            continue
        timestamp, values = parsed
        sensor = PxSensor(
            device_id=device.device_id,
            device_imei=device.hardware_id,
            timestamp=timestamp,
            provider=PROVIDER,
            type=DEVICE_TYPE,
            temperature=round_or_none(values.get("temperature"), 2),
            humidity=round_or_none(values.get("humidity"), 1),
            light_level=round_or_none(values.get("light"), 1),
            accelerometer=None,
            tilt=None,
            box_open=None,
        )
        readings.append(
            NormalizedReading(i, timestamp, sensor, None, round_or_none(values.get("probe_temperature"), 2))
        )

    fix_start = len(c.issues)
    fix = upload_fix(raw, device, ctx.now, c)
    same_instant = next((r for r in readings if fix and r.timestamp == fix["timestamp"]), None)
    if same_instant:
        same_instant.location = fix
    elif fix:
        readings.append(NormalizedReading(len(series.rows), fix["timestamp"], None, fix, extras={"kind": "upload_fix"}))
    c.tag_since(fix_start, same_instant.index if same_instant else len(series.rows))

    rows_dropped = sum(1 for r in readings if r.sensor) < len(series.rows)
    status: Status = (
        "rejected" if not readings else "partial" if rows_dropped or c.has_error("location") else "accepted"
    )
    shipment_ref = string(raw, "shipmentRef")
    return AdapterResult(status, device, ShipmentInfo(shipment_ref) if shipment_ref else None, readings, c.issues)


elpro_adapter = ProviderAdapter(
    slug="elpro",
    provider=PROVIDER,
    device_type=DEVICE_TYPE,
    transform_version="elpro@2",
    description="Passive data loggers (illustrative format): one upload = a time series of readings",
    transform=transform_elpro,
)
