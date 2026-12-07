import re
from typing import Any, Literal

from app.transform.common import (
    ACCURACY_RANGE_M,
    BATTERY_RANGE,
    HUMIDITY_RANGE,
    LUX_RANGE,
    UNSCALED_SENTINELS,
    IssueCollector,
    Range,
    accuracy_category,
    boolean,
    in_range,
    is_sentinel,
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
from app.transform.types import Json, PxAccelerometer, PxAddress, PxLocation, PxSensor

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
    value = raw.get("DeviceId")
    if value is None:
        return False
    if isinstance(value, str):
        return value.strip() != ""
    return True


def device_name_needing_imei_lookup(raw: Any) -> str | None:
    return string(raw, "DeviceName") if isinstance(raw, dict) and not has_device_id(raw) else None


def resolve_imei(raw: Json, device_name: str | None, resolved_imei: str | None, c: IssueCollector) -> str | None:
    raw_id = raw.get("DeviceId")
    if not has_device_id(raw):
        if resolved_imei:
            message = f'DeviceId missing; resolved to {resolved_imei} from previously seen DeviceName "{device_name}"'
            c.warn("payload", "DEVICE_IMEI_RESOLVED", "DeviceId", message)
            return resolved_imei
        if device_name:
            message = f'DeviceId missing and DeviceName "{device_name}" is not linked to a known IMEI'
        else:
            message = "DeviceId missing"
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
    epoch = num(raw, "EntryTimeEpoch", "payload", c)
    if epoch is None:
        return None
    if not float(epoch).is_integer() or epoch < 0:
        c.error(
            "payload", "INVALID_TIMESTAMP", "EntryTimeEpoch", "EntryTimeEpoch must be a non-negative integer", epoch
        )
        return None
    epoch = int(epoch)
    if epoch < SECONDS_THRESHOLD:
        unit = "seconds"
        ms = epoch * 1000
    elif epoch >= MICROS_THRESHOLD:
        unit = "microseconds"
        ms = epoch // 1000
    else:
        return epoch
    message = f"EntryTimeEpoch {epoch} looks like {unit}; converted to milliseconds"
    c.warn("payload", "TIMESTAMP_UNIT_NORMALIZED", "EntryTimeEpoch", message, epoch)
    return ms


def resolve_timestamp(raw: Json, now: int, c: IssueCollector) -> int | None:
    epoch_issues = IssueCollector()
    from_epoch = epoch_to_ms(raw, epoch_issues)
    if from_epoch is not None and not plausible_time(from_epoch, now, "EntryTimeEpoch", "payload", epoch_issues):
        from_epoch = None

    utc_str = string(raw, "EntryTimeUtc")
    from_utc = parse_iso_with_offset(utc_str)
    if from_epoch is None and from_utc is not None:
        for issue in epoch_issues.issues:
            issue.severity = "warning"
    c.issues.extend(epoch_issues.issues)

    if utc_str is not None and from_utc is None:
        message = "EntryTimeUtc is not an ISO-8601 time with Z or an offset; ignored"
        c.warn("payload", "INVALID_TIMESTAMP", "EntryTimeUtc", message, utc_str)
    if c.has_error("payload"):
        return None

    ts = from_epoch
    if ts is None and from_utc is not None:
        ts = from_utc
        message = "EntryTimeEpoch missing or unusable; used EntryTimeUtc"
        c.warn("payload", "TIMESTAMP_FROM_UTC_STRING", "EntryTimeUtc", message)
    elif ts is not None and from_utc is not None and abs(ts - from_utc) > UTC_MISMATCH_TOLERANCE_MS:
        diff_ms = ts - from_utc
        hint = ""
        if diff_ms % 900_000 == 0:
            hint = f" (exactly {fmt(diff_ms / 3_600_000)}h: EntryTimeUtc looks like local time labelled as UTC)"
        message = f"EntryTimeEpoch ({iso(ts)}) and EntryTimeUtc ({utc_str}) disagree{hint}; EntryTimeEpoch kept"
        c.warn("payload", "TIMESTAMP_MISMATCH", "EntryTimeUtc", message, {"diff_ms": diff_ms})

    if ts is None:
        message = "EntryTimeEpoch (or a valid EntryTimeUtc) is required"
        c.error("payload", "MISSING_TIMESTAMP", "EntryTimeEpoch", message)
        return None
    if not plausible_time(ts, now, "EntryTimeEpoch", "payload", c):
        return None
    return ts


def endpoint(ship: Json | None, key: str, c: IssueCollector) -> ShipmentEndpoint | None:
    path = f"Shipment.{key}"
    block = obj(ship, key, "location", c, path=path)
    if not block:
        return None
    latitude = num(block, "Latitude", "location", c, path=f"{path}.Latitude")
    longitude = num(block, "Longitude", "location", c, path=f"{path}.Longitude")
    address = string(block, "FormattedAddress")
    return ShipmentEndpoint(latitude, longitude, address)


def shipment_of(raw: Json, imei: str, c: IssueCollector) -> ShipmentInfo | None:
    ship = obj(raw, "Shipment", "location", c)
    shipment_id = string(raw, "ShipmentId")
    if not shipment_id:
        shipment_id = string(ship, "Id")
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
    block = obj(raw, "Accelerometer", "sensor", c)
    if not block:
        return None

    def axis(key: str, rng: Range) -> float | None:
        path = f"Accelerometer.{key}"
        value = num(block, key, "sensor", c, path=path)
        value = measurement(value, rng, path, "sensor", c)
        return round_or_none(value, 3)

    accel = PxAccelerometer(
        x=axis("X", ACCEL_AXIS_RANGE_G),
        y=axis("Y", ACCEL_AXIS_RANGE_G),
        z=axis("Z", ACCEL_AXIS_RANGE_G),
        magnitude=axis("G", ACCEL_MAGNITUDE_RANGE_G),
    )
    if all(value is None for value in accel.values()):
        return None
    return accel


def sensor_of(raw: Json, device_id: str, imei: str, ts: int, c: IssueCollector) -> PxSensor:
    temperature_block = obj(raw, "Temperature", "sensor", c)
    if raw.get("Temperature") is None:
        c.warn("sensor", "MISSING_TEMPERATURE", "Temperature", "Temperature block missing; temperature is null")

    humidity_block = obj(raw, "Humidity", "sensor", c)
    humidity = num(humidity_block, "Percentage", "sensor", c, path="Humidity.Percentage")

    light_block = obj(raw, "Light", "sensor", c)
    lux = num(light_block, "Lux", "sensor", c, path="Light.Lux")

    temperature = temperature_c(temperature_block, "Temperature", "sensor", c)
    humidity = measurement(humidity, HUMIDITY_RANGE, "Humidity.Percentage", "sensor", c)
    if is_sentinel(lux, "Light.Lux", "sensor", c, sentinels=UNSCALED_SENTINELS):
        lux = None
    lux = in_range(lux, LUX_RANGE, "Light.Lux", "sensor", c)
    accelerometer = accelerometer_of(raw, c)

    return PxSensor(
        device_id=device_id,
        device_imei=imei,
        timestamp=ts,
        provider=PROVIDER,
        type=DEVICE_TYPE,
        temperature=round_or_none(temperature, 2),
        humidity=round_or_none(humidity, 1),
        light_level=round_or_none(lux, 1),
        accelerometer=accelerometer,
        tilt=None,
        box_open=None,
    )


ACCURACY_UNITS = (("Meters", 1), ("Kilometers", 1000), ("Miles", 1609.344))


def accuracy_meters(loc: Json, c: IssueCollector) -> int | None:
    accuracy = obj(loc, "Accuracy", "location", c, path="Location.Accuracy")
    for unit, meters_per_unit in ACCURACY_UNITS:
        path = f"Location.Accuracy.{unit}"
        amount = num(accuracy, unit, "location", c, path=path)
        if amount is None:
            continue
        unit_max = ACCURACY_RANGE_M.max / meters_per_unit
        amount = in_range(amount, Range(0, unit_max), path, "location", c)
        if amount is None:
            return None
        meters = amount * meters_per_unit
        return round_int(meters)
    return None


def location_source(loc: Json, c: IssueCollector) -> str | None:
    method = string(loc, "LocationMethod")
    if not method:
        return None
    known = LOCATION_SOURCES.get(method.lower())
    if known:
        return known
    message = f'Unknown LocationMethod "{method}"; passed through'
    c.warn("location", "UNKNOWN_LOCATION_METHOD", "Location.LocationMethod", message)
    return method


def location_of(raw: Json, device_id: str, imei: str, ts: int, c: IssueCollector) -> PxLocation | None:
    loc = obj(raw, "Location", "location", c)
    if not loc:
        c.error("location", "MISSING_LOCATION", "Location", "Location block missing; no location record produced")
        return None
    lat = num(loc, "Latitude", "location", c, path="Location.Latitude")
    lon = num(loc, "Longitude", "location", c, path="Location.Longitude")
    if not valid_coordinates(lat, lon, "Location", c):
        return None
    assert lat is not None and lon is not None

    accuracy = accuracy_meters(loc, c)

    battery_block = obj(raw, "Battery", "location", c)
    battery = num(battery_block, "Percentage", "location", c, path="Battery.Percentage")

    cellular_block = obj(raw, "Cellular", "location", c)
    dbm = num(cellular_block, "Dbm", "location", c, path="Cellular.Dbm")

    wifi_path = "Location.WifiAccessPointUsedCount"
    wifi = num(loc, "WifiAccessPointUsedCount", "location", c, path=wifi_path)

    source = location_source(loc, c)
    battery = in_range(battery, BATTERY_RANGE, "Battery.Percentage", "location", c)
    dbm = in_range(dbm, CELLULAR_DBM_RANGE, "Cellular.Dbm", "location", c)
    wifi = in_range(wifi, WIFI_COUNT_RANGE, wifi_path, "location", c)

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
        location_source=source,
        address=address_of(loc),
        battery_level=round_int(battery),
        cellular_dbm=round_or_none(dbm, 2),
        cellular_network_type=None,
        cellular_operator=None,
        wifi_access_points=round_int(wifi),
    )


def address_of(loc: Json) -> PxAddress | None:
    full_address = string(loc, "FormattedAddress")
    if full_address is None:
        return None
    return PxAddress(street=None, locality=None, state=None, country=None, postal_code=None, full_address=full_address)


def dict_or_none(value: Any) -> Json | None:
    if isinstance(value, dict):
        return value
    return None


def extras_of(raw: Json) -> Json:
    battery = dict_or_none(raw.get("Battery"))
    loc = dict_or_none(raw.get("Location"))
    cellular = dict_or_none(raw.get("Cellular"))

    towers = None
    if loc:
        towers = coerce_number(loc.get("CellTowerUsedCount")).value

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
        return AdapterResult("rejected", device, None, None, c.issues)

    if not isinstance(raw, dict):
        c.error("payload", "INVALID_PAYLOAD", "$", "Payload must be a JSON object")
        return rejected()

    device_name = string(raw, "DeviceName")
    if not device_name:
        c.error("payload", "MISSING_DEVICE_NAME", "DeviceName", "DeviceName is required (it becomes device_id)")
    imei = resolve_imei(raw, device_name, ctx.resolved_hardware_id, c)
    ts = resolve_timestamp(raw, ctx.now, c)
    raw_account_id = num(raw, "AccountId", "payload", c)
    account_id = None
    if raw_account_id is not None and is_safe_integer(raw_account_id):
        account_id = int(raw_account_id)
    elif raw_account_id is not None:
        c.warn("payload", "INVALID_TYPE", "AccountId", "AccountId is not an integer; dropped", raw_account_id)
    device = DeviceIdentity(
        device_id=device_name,
        hardware_id=imei,
        entity_name=string(raw, "EntityName"),
        account_id=account_id,
    )
    if not device_name or not imei or ts is None or c.has_error("payload"):
        return rejected(device)

    sensor = sensor_of(raw, device_name, imei, ts, c)
    location = location_of(raw, device_name, imei, ts, c)

    probe_block = obj(raw, "ProbeTemperature", "sensor", c)
    probe = temperature_c(probe_block, "ProbeTemperature", "sensor", c)
    probe = round_or_none(probe, 2)

    reading = NormalizedReading(ts, sensor, location, probe, extras_of(raw))
    shipment = shipment_of(raw, imei, c)
    status: Literal["accepted", "partial"] = "accepted" if location else "partial"
    return AdapterResult(status, device, shipment, reading, c.issues)


tive_adapter = ProviderAdapter(
    slug="tive",
    provider=PROVIDER,
    device_type=DEVICE_TYPE,
    transform_version="tive@4",
    transform=transform_tive,
    device_name_to_resolve=device_name_needing_imei_lookup,
)
