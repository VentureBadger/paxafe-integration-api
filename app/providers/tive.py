import re
from typing import Any

from app.transform.address import parse_formatted_address
from app.transform.common import (
    ACCURACY_RANGE_M,
    BATTERY_RANGE,
    HUMIDITY_RANGE,
    LUX_RANGE,
    IssueCollector,
    Range,
    accuracy_category,
    boolean,
    in_range,
    iso,
    measurement,
    num,
    obj,
    parse_iso_with_offset,
    plausible_time,
    string,
    temperature_c,
    valid_coordinates,
)
from app.transform.numbers import coerce_number, fmt, is_safe_integer, round_int, round_or_none
from app.transform.types import Json, PxAccelerometer, PxLocation, PxSensor

from .base import (
    NO_DEVICE,
    AdapterContext,
    AdapterResult,
    DeviceIdentity,
    NormalizedReading,
    ProviderAdapter,
    ShipmentEndpoint,
    ShipmentInfo,
)

PROVIDER = "Tive"
DEVICE_TYPE = "Active"

# Below 1e11 an epoch is in seconds (1e11 ms is 1973), above 1e14 in microseconds (1e14 ms is year 5138).
SECONDS_THRESHOLD = 1e11
MICROS_THRESHOLD = 1e14
UTC_MISMATCH_TOLERANCE_MS = 1000

ACCEL_AXIS_RANGE_G = Range(-16, 16)
ACCEL_MAGNITUDE_RANGE_G = Range(0, 28)
CELLULAR_DBM_RANGE = Range(-150, -20)
WIFI_COUNT_RANGE = Range(0, 1000)

LOCATION_SOURCES = {"gps": "GPS", "wifi": "WiFi", "cell": "Cellular"}
IMEI_PATTERN = re.compile(r"[0-9]{15}")


def has_device_id(raw: Json) -> bool:
    return raw.get("DeviceId") not in (None, "")


def device_name_needing_imei_lookup(raw: Any) -> str | None:
    return string(raw, "DeviceName") if isinstance(raw, dict) and not has_device_id(raw) else None


def resolve_imei(raw: Json, device_name: str | None, resolved_imei: str | None, c: IssueCollector) -> str | None:
    raw_id = raw.get("DeviceId")
    if not has_device_id(raw):
        if resolved_imei:
            message = f'DeviceId missing; resolved to {resolved_imei} from previously seen DeviceName "{device_name}"'
            c.warn("payload", "DEVICE_IMEI_RESOLVED", "DeviceId", message)
            return resolved_imei
        message = (
            f'DeviceId missing and DeviceName "{device_name}" is not linked to a known IMEI'
            if device_name
            else "DeviceId missing"
        )
        c.error("payload", "MISSING_DEVICE_IMEI", "DeviceId", message)
        return None

    imei = None
    if isinstance(raw_id, int | float) and not isinstance(raw_id, bool) and is_safe_integer(raw_id):
        imei = str(int(raw_id))
        c.warn(
            "payload", "DEVICE_IMEI_COERCED", "DeviceId", "DeviceId was sent as a number; converted to string", raw_id
        )
    elif isinstance(raw_id, str):
        imei = raw_id.strip()
    if imei is not None and IMEI_PATTERN.fullmatch(imei):
        return imei
    c.error("payload", "INVALID_DEVICE_IMEI", "DeviceId", "DeviceId must be a 15-digit IMEI", raw_id)
    return None


def epoch_to_ms(raw: Json, c: IssueCollector) -> int | None:
    epoch = num(raw, "EntryTimeEpoch", "EntryTimeEpoch", "payload", c)
    if epoch is None:
        return None
    if not float(epoch).is_integer() or epoch < 0:
        c.error(
            "payload", "INVALID_TIMESTAMP", "EntryTimeEpoch", "EntryTimeEpoch must be a non-negative integer", epoch
        )
        return None
    epoch = int(epoch)
    unit = "seconds" if epoch < SECONDS_THRESHOLD else "microseconds" if epoch >= MICROS_THRESHOLD else None
    if unit:
        message = f"EntryTimeEpoch {epoch} looks like {unit}; converted to milliseconds"
        c.warn("payload", "TIMESTAMP_UNIT_NORMALIZED", "EntryTimeEpoch", message, epoch)
    return epoch * 1000 if unit == "seconds" else epoch // 1000 if unit == "microseconds" else epoch


def resolve_timestamp(raw: Json, now: int, c: IssueCollector) -> int | None:
    from_epoch = epoch_to_ms(raw, c)
    utc_str = string(raw, "EntryTimeUtc")
    from_utc = parse_iso_with_offset(utc_str)
    if utc_str is not None and from_utc is None:
        message = "EntryTimeUtc is not an ISO-8601 time with Z or an offset; ignored"
        c.warn("payload", "INVALID_TIMESTAMP", "EntryTimeUtc", message, utc_str)
    if c.has_error("payload"):
        return None

    ts = from_epoch
    if ts is None and from_utc is not None:
        ts = from_utc
        c.warn("payload", "TIMESTAMP_FROM_UTC_STRING", "EntryTimeUtc", "EntryTimeEpoch missing; used EntryTimeUtc")
    elif ts is not None and from_utc is not None and abs(ts - from_utc) > UTC_MISMATCH_TOLERANCE_MS:
        diff_ms = ts - from_utc
        hint = (
            f" (exactly {fmt(diff_ms / 3_600_000)}h: EntryTimeUtc looks like local time labelled as UTC)"
            if diff_ms % 900_000 == 0
            else ""
        )
        message = f"EntryTimeEpoch ({iso(ts)}) and EntryTimeUtc ({utc_str}) disagree{hint}; EntryTimeEpoch kept"
        c.warn("payload", "TIMESTAMP_MISMATCH", "EntryTimeUtc", message, {"diff_ms": diff_ms})

    if ts is None:
        c.error(
            "payload", "MISSING_TIMESTAMP", "EntryTimeEpoch", "EntryTimeEpoch (or a valid EntryTimeUtc) is required"
        )
        return None
    return ts if plausible_time(ts, now, "EntryTimeEpoch", "payload", c) else None


def endpoint(ship: Json | None, key: str, c: IssueCollector) -> ShipmentEndpoint | None:
    path = f"Shipment.{key}"
    block = obj(ship, key, path, "location", c)
    if not block:
        return None
    return ShipmentEndpoint(
        latitude=num(block, "Latitude", f"{path}.Latitude", "location", c),
        longitude=num(block, "Longitude", f"{path}.Longitude", "location", c),
        address=string(block, "FormattedAddress"),
    )


def shipment_of(raw: Json, imei: str, c: IssueCollector) -> ShipmentInfo | None:
    ship = obj(raw, "Shipment", "Shipment", "location", c)
    shipment_id = string(raw, "ShipmentId") or string(ship, "Id")
    if not shipment_id:
        return None
    ship_device = string(ship, "DeviceId")
    if ship_device and ship_device != imei:
        message = (
            f"Shipment.DeviceId ({ship_device}) differs from DeviceId ({imei}); the reading is attributed to DeviceId"
        )
        c.warn("payload", "SHIPMENT_DEVICE_MISMATCH", "Shipment.DeviceId", message)
    return ShipmentInfo(
        shipment_id=shipment_id,
        public_shipment_id=string(raw, "PublicShipmentId"),
        description=string(ship, "Description"),
        carrier=string(ship, "Carrier"),
        ship_from=endpoint(ship, "ShipFrom", c),
        ship_to=endpoint(ship, "ShipTo", c),
    )


def accelerometer_of(raw: Json, c: IssueCollector) -> PxAccelerometer | None:
    block = obj(raw, "Accelerometer", "Accelerometer", "sensor", c)
    if not block:
        return None

    def axis(key: str, rng: Range) -> float | None:
        path = f"Accelerometer.{key}"
        return round_or_none(measurement(num(block, key, path, "sensor", c), rng, path, "sensor", c), 3)

    accel = PxAccelerometer(
        x=axis("X", ACCEL_AXIS_RANGE_G),
        y=axis("Y", ACCEL_AXIS_RANGE_G),
        z=axis("Z", ACCEL_AXIS_RANGE_G),
        magnitude=axis("G", ACCEL_MAGNITUDE_RANGE_G),
    )
    return None if all(v is None for v in accel.values()) else accel


def sensor_of(raw: Json, device_id: str, imei: str, ts: int, c: IssueCollector) -> PxSensor:
    temp_block = obj(raw, "Temperature", "Temperature", "sensor", c)
    if not temp_block:
        c.warn("sensor", "MISSING_TEMPERATURE", "Temperature", "Temperature block missing; temperature is null")
    humidity = num(obj(raw, "Humidity", "Humidity", "sensor", c), "Percentage", "Humidity.Percentage", "sensor", c)
    lux = num(obj(raw, "Light", "Light", "sensor", c), "Lux", "Light.Lux", "sensor", c)
    return PxSensor(
        device_id=device_id,
        device_imei=imei,
        timestamp=ts,
        provider=PROVIDER,
        type=DEVICE_TYPE,
        temperature=round_or_none(temperature_c(temp_block, "Temperature", "sensor", c), 2),
        humidity=round_or_none(measurement(humidity, HUMIDITY_RANGE, "Humidity.Percentage", "sensor", c), 1),
        light_level=round_or_none(measurement(lux, LUX_RANGE, "Light.Lux", "sensor", c), 1),
        accelerometer=accelerometer_of(raw, c),
        tilt=None,
        box_open=None,
    )


def accuracy_meters(loc: Json, c: IssueCollector) -> int | None:
    acc = obj(loc, "Accuracy", "Location.Accuracy", "location", c)
    meters = num(acc, "Meters", "Location.Accuracy.Meters", "location", c)
    km = num(acc, "Kilometers", "Location.Accuracy.Kilometers", "location", c) if meters is None else None
    miles = num(acc, "Miles", "Location.Accuracy.Miles", "location", c) if meters is None and km is None else None
    value = (
        meters
        if meters is not None
        else km * 1000
        if km is not None
        else miles * 1609.344
        if miles is not None
        else None
    )
    return round_int(in_range(value, ACCURACY_RANGE_M, "Location.Accuracy.Meters", "location", c))


def location_source(loc: Json, c: IssueCollector) -> str | None:
    method = string(loc, "LocationMethod")
    if not method:
        return None
    known = LOCATION_SOURCES.get(method.lower())
    if not known:
        c.warn(
            "location",
            "UNKNOWN_LOCATION_METHOD",
            "Location.LocationMethod",
            f'Unknown LocationMethod "{method}"; passed through',
        )
    return known or method


def location_of(raw: Json, device_id: str, imei: str, ts: int, c: IssueCollector) -> PxLocation | None:
    loc = obj(raw, "Location", "Location", "location", c)
    if not loc:
        c.error("location", "MISSING_LOCATION", "Location", "Location block missing; no location record produced")
        return None
    lat = num(loc, "Latitude", "Location.Latitude", "location", c)
    lon = num(loc, "Longitude", "Location.Longitude", "location", c)
    if not valid_coordinates(lat, lon, "Location", c):
        return None
    assert lat is not None and lon is not None

    accuracy = accuracy_meters(loc, c)
    battery = num(obj(raw, "Battery", "Battery", "location", c), "Percentage", "Battery.Percentage", "location", c)
    dbm = num(obj(raw, "Cellular", "Cellular", "location", c), "Dbm", "Cellular.Dbm", "location", c)
    wifi = num(loc, "WifiAccessPointUsedCount", "Location.WifiAccessPointUsedCount", "location", c)
    return PxLocation(
        device_id=device_id,
        device_imei=imei,
        timestamp=ts,
        provider=PROVIDER,
        type=DEVICE_TYPE,
        latitude=lat,
        longitude=lon,
        altitude=None,
        location_accuracy=accuracy,
        location_accuracy_category=accuracy_category(accuracy),
        location_source=location_source(loc, c),
        address=parse_formatted_address(string(loc, "FormattedAddress")),
        battery_level=round_int(in_range(battery, BATTERY_RANGE, "Battery.Percentage", "location", c)),
        cellular_dbm=round_or_none(in_range(dbm, CELLULAR_DBM_RANGE, "Cellular.Dbm", "location", c), 2),
        cellular_network_type=None,
        cellular_operator=None,
        wifi_access_points=round_int(
            in_range(wifi, WIFI_COUNT_RANGE, "Location.WifiAccessPointUsedCount", "location", c)
        ),
    )


def extras_of(raw: Json) -> Json:
    battery = raw.get("Battery") if isinstance(raw.get("Battery"), dict) else None
    loc = raw.get("Location") if isinstance(raw.get("Location"), dict) else None
    cellular = raw.get("Cellular") if isinstance(raw.get("Cellular"), dict) else None
    towers = coerce_number(loc.get("CellTowerUsedCount") if loc else None).value
    extras = {
        "battery_estimation": string(battery, "Estimation"),
        "battery_is_charging": boolean(battery, "IsCharging"),
        "cellular_signal_strength": string(cellular, "SignalStrength"),
        "geolocation_source_name": string(loc, "GeolocationSourceName"),
        "cell_tower_count": round_int(towers),
    }
    return {k: v for k, v in extras.items() if v is not None}


def transform_tive(raw: Any, ctx: AdapterContext) -> AdapterResult:
    c = IssueCollector()

    def rejected(device: DeviceIdentity = NO_DEVICE) -> AdapterResult:
        return AdapterResult("rejected", device, None, [], c.issues)

    if not isinstance(raw, dict):
        c.error("payload", "INVALID_PAYLOAD", "$", "Payload must be a JSON object")
        return rejected()

    device_name = string(raw, "DeviceName")
    if not device_name:
        c.error("payload", "MISSING_DEVICE_NAME", "DeviceName", "DeviceName is required (it becomes device_id)")
    imei = resolve_imei(raw, device_name, ctx.resolved_hardware_id, c)
    ts = resolve_timestamp(raw, ctx.now, c)
    account_id = num(raw, "AccountId", "AccountId", "payload", c)
    device = DeviceIdentity(
        device_id=device_name,
        hardware_id=imei,
        entity_name=string(raw, "EntityName"),
        account_id=int(account_id) if account_id is not None and is_safe_integer(account_id) else None,
    )
    if not device_name or not imei or ts is None or c.has_error("payload"):
        return rejected(device)

    sensor = sensor_of(raw, device_name, imei, ts, c)
    location = location_of(raw, device_name, imei, ts, c)
    probe = temperature_c(
        obj(raw, "ProbeTemperature", "ProbeTemperature", "sensor", c), "ProbeTemperature", "sensor", c
    )
    reading = NormalizedReading(0, ts, sensor, location, round_or_none(probe, 2), extras_of(raw))
    return AdapterResult("accepted" if location else "partial", device, shipment_of(raw, imei, c), [reading], c.issues)


tive_adapter = ProviderAdapter(
    slug="tive",
    provider=PROVIDER,
    device_type=DEVICE_TYPE,
    transform_version="tive@2",
    description="Tive real-time trackers: one reading (sensor + location) per webhook",
    transform=transform_tive,
    identity_lookup=device_name_needing_imei_lookup,
)
