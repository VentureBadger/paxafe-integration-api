import secrets
import time
import uuid
from dataclasses import dataclass, field, replace
from datetime import datetime
from typing import Any, Literal

import psycopg
from psycopg.types.json import Jsonb

from .db import Conn
from .providers.base import AdapterContext, AdapterResult, NormalizedReading, ProviderAdapter, ShipmentEndpoint
from .transform.common import to_datetime
from .transform.contract import contract_errors
from .transform.types import Issue, Json, PxLocation, Scope

TX_STATEMENT_TIMEOUT = "10s"
TX_LOCK_TIMEOUT = "5s"

IngestStatus = Literal["accepted", "partial", "duplicate", "conflict", "rejected"]
WriteOutcome = Literal["inserted", "updated", "unchanged", "duplicate", "conflict", "dropped"]
STORED: tuple[WriteOutcome, ...] = ("inserted", "updated", "unchanged")


@dataclass
class Persisted:
    status: IngestStatus
    reading: Json | None
    issues: list[Issue]


@dataclass(frozen=True)
class IngestContext:
    request_id: str
    api_client_id: str | None
    now: int | None = None


@dataclass
class IngestResponse:
    request_id: str
    event_id: str
    provider: str
    status: IngestStatus
    reading: Json | None = None
    issues: list[Issue] = field(default_factory=list)

    def to_dict(self) -> Json:
        return {
            "request_id": self.request_id,
            "event_id": self.event_id,
            "provider": self.provider,
            "status": self.status,
            "reading": self.reading,
            "issues": [issue.to_dict() for issue in self.issues],
        }


def uuid7() -> uuid.UUID:
    # RFC 9562 layout: 48-bit ms timestamp, version 7, 12 random bits, variant 0b10, 62 random bits.
    ms = time.time_ns() // 1_000_000
    value = ms << 80
    value |= 0x7 << 76
    value |= secrets.randbits(12) << 64
    value |= 0b10 << 62
    value |= secrets.randbits(62)
    return uuid.UUID(int=value)


def now_ms() -> int:
    return time.time_ns() // 1_000_000


def http_status_for(status: IngestStatus) -> int:
    return 422 if status == "rejected" else 200


def contract_checked(
    provider: str,
    hardware_id: str | None,
    kind: Literal["sensor", "location"],
    record: Any,
    issues: list[Issue],
) -> Any:
    if record is None:
        return None
    errors = contract_errors(kind, record)
    record_provider = record.get("provider")
    if record_provider != provider:
        errors.append(f'provider is "{record_provider}", expected "{provider}"')
    if record.get("device_imei") != hardware_id:
        errors.append("device_imei does not match the delivery's device")
    if not errors:
        return record
    reasons = "; ".join(errors)
    message = f"{kind} record failed the PAXAFE contract: {reasons}"
    issues.append(Issue("CONTRACT_VIOLATION", "error", kind, "$", message))
    return None


def enforce_contract(adapter: ProviderAdapter, result: AdapterResult) -> AdapterResult:
    reading = result.reading
    if result.status == "rejected" or reading is None:
        return result
    issues = list(result.issues)
    hardware_id = result.device.hardware_id
    sensor = contract_checked(adapter.provider, hardware_id, "sensor", reading.sensor, issues)
    location = contract_checked(adapter.provider, hardware_id, "location", reading.location, issues)

    if sensor is None and location is None:
        return replace(result, status="rejected", reading=None, issues=issues)
    status = result.status
    if len(issues) > len(result.issues):
        status = "partial"
    checked = replace(reading, sensor=sensor, location=location)
    return replace(result, status=status, reading=checked, issues=issues)


KEY_COLUMNS = ("device_imei", "recorded_at", "provider")


def sensor_row(r: NormalizedReading) -> Json:
    s = r.sensor
    assert s is not None
    accel: Json = dict(s["accelerometer"] or {})
    return {
        "device_id": s["device_id"],
        "device_type": s["type"],
        "temperature_c": s["temperature"],
        "probe_temperature_c": r.probe_temperature,
        "humidity_pct": s["humidity"],
        "light_lux": s["light_level"],
        "accel_x": accel.get("x"),
        "accel_y": accel.get("y"),
        "accel_z": accel.get("z"),
        "accel_magnitude": accel.get("magnitude"),
        "box_open": s["box_open"],
        "extras": Jsonb(r.extras),
    }


def location_row(loc: PxLocation) -> Json:
    address: Json = dict(loc["address"] or {})
    return {
        "device_id": loc["device_id"],
        "device_type": loc["type"],
        "latitude": loc["latitude"],
        "longitude": loc["longitude"],
        "altitude_m": loc["altitude"],
        "location_accuracy_m": loc["location_accuracy"],
        "location_accuracy_category": loc["location_accuracy_category"],
        "location_source": loc["location_source"],
        "full_address": address.get("full_address"),
        "battery_level": loc["battery_level"],
        "cellular_dbm": loc["cellular_dbm"],
        "wifi_access_points": loc["wifi_access_points"],
    }


def write_reading(conn: Conn, table: str, row: Json) -> WriteOutcome:
    names = list(row)
    mutable = [n for n in names if n not in KEY_COLUMNS and n != "event_id"]
    column_list = ", ".join(names)
    placeholders = ", ".join(["%s"] * len(names))
    assignments = ", ".join(f"{n} = excluded.{n}" for n in mutable)
    current = ", ".join(f"{table}.{n}" for n in mutable)
    incoming = ", ".join(f"excluded.{n}" for n in mutable)

    # First write wins: only the event that inserted a row may update it (reprocessing). xmax = 0 marks new rows.
    written = conn.execute(
        f"insert into {table} ({column_list}) values ({placeholders})"
        f" on conflict (device_imei, recorded_at, provider) do update set {assignments}"
        f" where {table}.event_id = excluded.event_id and ({current}) is distinct from ({incoming})"
        " returning (xmax = 0) as inserted",
        list(row.values()),
    ).fetchone()
    if written and written["inserted"]:
        return "inserted"
    if written:
        return "updated"

    existing = conn.execute(
        f"select event_id::text, px_payload from {table} where device_imei = %s and provider = %s and recorded_at = %s",
        [row["device_imei"], row["provider"], row["recorded_at"]],
    ).fetchone()
    assert existing is not None
    if existing["event_id"] == row["event_id"]:
        return "unchanged"
    if existing["px_payload"] == row["px_payload"].obj:
        return "duplicate"
    return "conflict"


def flags_for(issues: list[Issue], scope: str) -> list[str]:
    flags: list[str] = []
    for issue in issues:
        if issue.scope in (scope, "payload") and issue.code not in flags:
            flags.append(issue.code)
    return flags


def upsert_device(conn: Conn, adapter: ProviderAdapter, result: AdapterResult, latest: datetime) -> None:
    d = result.device
    conn.execute(
        """
        insert into devices (provider, device_imei, device_name, entity_name, account_id, last_reading_at)
        values (%s, %s, %s, %s, %s, %s)
        on conflict (provider, device_imei) do update set
          device_name = case when excluded.last_reading_at >= coalesce(devices.last_reading_at, '-infinity')
                             then excluded.device_name else devices.device_name end,
          entity_name = case when excluded.last_reading_at >= coalesce(devices.last_reading_at, '-infinity')
                             then coalesce(excluded.entity_name, devices.entity_name) else devices.entity_name end,
          account_id = case when excluded.last_reading_at >= coalesce(devices.last_reading_at, '-infinity')
                            then coalesce(excluded.account_id, devices.account_id) else devices.account_id end,
          last_seen_at = now(),
          last_reading_at = greatest(devices.last_reading_at, excluded.last_reading_at)
        """,
        [adapter.provider, d.hardware_id, d.device_id, d.entity_name, d.account_id, latest],
    )


def endpoint_columns(endpoint: ShipmentEndpoint | None) -> list[Any]:
    if endpoint is None:
        return [None, None, None]
    return [endpoint.latitude, endpoint.longitude, endpoint.address]


def upsert_shipment(conn: Conn, result: AdapterResult, latest: datetime) -> None:
    s = result.shipment
    if not s:
        return
    conn.execute(
        """
        insert into shipments (shipment_id, public_shipment_id, description, carrier,
          ship_from_lat, ship_from_lng, ship_from_address, ship_to_lat, ship_to_lng, ship_to_address, last_reading_at)
        values (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
        on conflict (shipment_id) do update set
          public_shipment_id = coalesce(excluded.public_shipment_id, shipments.public_shipment_id),
          description = coalesce(excluded.description, shipments.description),
          carrier = coalesce(excluded.carrier, shipments.carrier),
          ship_from_lat = case when excluded.ship_from_lat is null and excluded.ship_from_address is null
                               then shipments.ship_from_lat else excluded.ship_from_lat end,
          ship_from_lng = case when excluded.ship_from_lat is null and excluded.ship_from_address is null
                               then shipments.ship_from_lng else excluded.ship_from_lng end,
          ship_from_address = case when excluded.ship_from_lat is null and excluded.ship_from_address is null
                                   then shipments.ship_from_address else excluded.ship_from_address end,
          ship_to_lat = case when excluded.ship_to_lat is null and excluded.ship_to_address is null
                             then shipments.ship_to_lat else excluded.ship_to_lat end,
          ship_to_lng = case when excluded.ship_to_lat is null and excluded.ship_to_address is null
                             then shipments.ship_to_lng else excluded.ship_to_lng end,
          ship_to_address = case when excluded.ship_to_lat is null and excluded.ship_to_address is null
                                 then shipments.ship_to_address else excluded.ship_to_address end,
          last_seen_at = now(),
          last_reading_at = excluded.last_reading_at
        where excluded.last_reading_at >= coalesce(shipments.last_reading_at, '-infinity')
        """,
        [
            s.shipment_id,
            s.public_shipment_id,
            s.description,
            s.carrier,
            *endpoint_columns(s.ship_from),
            *endpoint_columns(s.ship_to),
            latest,
        ],
    )


def persist_result(conn: Conn, adapter: ProviderAdapter, result: AdapterResult, event_id: str) -> Persisted:
    issues = list(result.issues)
    reading = result.reading
    if result.status == "rejected" or not result.device.hardware_id or reading is None:
        return Persisted("rejected", None, issues)

    shipment_id = None
    if result.shipment:
        shipment_id = result.shipment.shipment_id

    def common(record: Json, scope: str) -> Json:
        return {
            "device_imei": record["device_imei"],
            "recorded_at": to_datetime(record["timestamp"]),
            "provider": record["provider"],
            "event_id": event_id,
            "shipment_id": shipment_id,
            "quality_flags": flags_for(issues, scope),
            "transform_version": adapter.transform_version,
            "px_payload": Jsonb(record),
        }

    sensor: WriteOutcome = "dropped"
    if reading.sensor:
        record = dict(reading.sensor)
        row = common(record, "sensor") | sensor_row(reading)
        sensor = write_reading(conn, "sensor_readings", row)
    location: WriteOutcome = "dropped"
    if reading.location:
        record = dict(reading.location)
        row = common(record, "location") | location_row(reading.location)
        location = write_reading(conn, "location_readings", row)

    scope: Scope
    for scope, outcome in (("sensor", sensor), ("location", location)):
        if outcome == "conflict":
            message = f"Another delivery already stored a different {scope} reading for this device and time; the first one is kept"
            issues.append(Issue("READING_ALREADY_EXISTS", "warning", scope, "timestamp", message))

    stored = sensor in STORED or location in STORED
    if stored:
        latest = to_datetime(reading.timestamp)
        upsert_device(conn, adapter, result, latest)
        upsert_shipment(conn, result, latest)

    status: IngestStatus
    if stored:
        status = result.status
    elif "conflict" in (sensor, location):
        status = "conflict"
    else:
        status = "duplicate"
    reading_result = {
        "timestamp": reading.timestamp,
        "sensor": {"stored": sensor in STORED, "outcome": sensor, "data": reading.sensor},
        "location": {"stored": location in STORED, "outcome": location, "data": reading.location},
    }
    return Persisted(status, reading_result, issues)


def unique_hardware_id_for_name(conn: Conn, adapter: ProviderAdapter, raw: Any) -> str | None:
    if not adapter.device_name_to_resolve:
        return None
    name = adapter.device_name_to_resolve(raw)
    if not name:
        return None
    matches = conn.execute(
        "select device_imei from devices where provider = %s and device_name = %s limit 2", [adapter.provider, name]
    ).fetchall()
    if len(matches) != 1:
        return None
    return matches[0]["device_imei"]


def run_adapter(conn: Conn, adapter: ProviderAdapter, raw: Any, now: int) -> AdapterResult:
    resolved = unique_hardware_id_for_name(conn, adapter, raw)
    result = adapter.transform(raw, AdapterContext(now, resolved))
    return enforce_contract(adapter, result)


def event_columns(adapter: ProviderAdapter, result: AdapterResult, persisted: Persisted) -> Json:
    shipment_id = None
    if result.shipment:
        shipment_id = result.shipment.shipment_id
    reading_at = None
    if result.reading:
        reading_at = to_datetime(result.reading.timestamp)
    return {
        "status": persisted.status,
        "issues": Jsonb([i.to_dict() for i in persisted.issues]),
        "transform_version": adapter.transform_version,
        "device_imei": result.device.hardware_id,
        "device_name": result.device.device_id,
        "account_id": result.device.account_id,
        "shipment_id": shipment_id,
        "reading_at": reading_at,
    }


def insert_event(conn: Conn, row: Json) -> None:
    columns = ", ".join(row)
    placeholders = ", ".join(["%s"] * len(row))
    conn.execute(f"insert into ingest_events ({columns}) values ({placeholders})", list(row.values()))


def set_timeouts(conn: Conn) -> None:
    conn.execute(
        "select set_config('statement_timeout', %s, true), set_config('lock_timeout', %s, true)",
        [TX_STATEMENT_TIMEOUT, TX_LOCK_TIMEOUT],
    )


def is_data_error(err: Exception) -> bool:
    code = getattr(err, "sqlstate", None)
    if not code:
        return False
    return code.startswith(("22", "54")) or code == "23514"


def ingest_payload(conn: Conn, adapter: ProviderAdapter, raw: Any, ctx: IngestContext) -> IngestResponse:
    started = time.monotonic()
    event_id = str(uuid7())
    response = IngestResponse(ctx.request_id, event_id, adapter.provider, "rejected")
    identity = {
        "id": event_id,
        "request_id": ctx.request_id,
        "api_client_id": ctx.api_client_id,
        "provider": adapter.provider,
    }

    def elapsed_ms() -> int:
        return round((time.monotonic() - started) * 1000)

    try:
        with conn.transaction():
            set_timeouts(conn)
            now = ctx.now
            if now is None:
                now = now_ms()
            result = run_adapter(conn, adapter, raw, now)
            persisted = persist_result(conn, adapter, result, event_id)
            columns = event_columns(adapter, result, persisted)
            stored = {"raw_payload": Jsonb(raw), "processing_ms": elapsed_ms()}
            insert_event(conn, identity | columns | stored)
            return replace(response, status=persisted.status, reading=persisted.reading, issues=persisted.issues)
    except psycopg.Error as err:
        if not is_data_error(err):
            raise
        message = f"The database refused a value (SQLSTATE {err.sqlstate})"
        issue = Issue("UNSTORABLE_VALUE", "error", "payload", "$", message)
        rejected = {"status": "rejected", "raw_payload": Jsonb(raw), "issues": Jsonb([issue.to_dict()])}
        insert_event(conn, identity | rejected)
        return replace(response, issues=[issue])


def record_unparseable_body(conn: Conn, provider: str, body: str, ctx: IngestContext, message: str) -> str:
    event_id = str(uuid7())
    issue = Issue("INVALID_PAYLOAD", "error", "payload", "$", message)
    insert_event(
        conn,
        {
            "id": event_id,
            "request_id": ctx.request_id,
            "api_client_id": ctx.api_client_id,
            "provider": provider,
            "raw_body": body[:65_536].replace("\0", "\\u0000"),
            "status": "rejected",
            "issues": Jsonb([issue.to_dict()]),
        },
    )
    return event_id
