import hashlib
import json
import secrets
import time
import uuid
from collections import defaultdict
from dataclasses import dataclass, field, replace
from datetime import datetime
from typing import Any, Literal

import psycopg
from psycopg.types.json import Jsonb

from .db import Conn
from .providers.base import AdapterContext, AdapterResult, NormalizedReading, ProviderAdapter, ShipmentEndpoint
from .transform.common import iso, to_datetime, to_ms
from .transform.contract import contract_errors
from .transform.numbers import haversine_km
from .transform.types import Issue, Json, PxLocation, PxSensor, Scope

MAX_PLAUSIBLE_SPEED_KMH = 1000
MIN_SPEED_WINDOW_MS = 60_000
TX_STATEMENT_TIMEOUT = "10s"
TX_LOCK_TIMEOUT = "5s"

IngestStatus = Literal["accepted", "partial", "duplicate", "conflict", "rejected"]
WriteOutcome = Literal["inserted", "updated", "unchanged", "duplicate", "conflict", "dropped"]
STORED: tuple[WriteOutcome, ...] = ("inserted", "updated", "unchanged")


@dataclass
class Persisted:
    status: IngestStatus
    readings: list[Json]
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
    readings: list[Json] = field(default_factory=list)
    issues: list[Issue] = field(default_factory=list)
    duplicate_of: str | None = None

    def to_dict(self) -> Json:
        body: Json = {
            "request_id": self.request_id,
            "event_id": self.event_id,
            "provider": self.provider,
            "status": self.status,
        }
        if self.duplicate_of:
            body["duplicate_of"] = self.duplicate_of
        body["readings"] = self.readings
        body["issues"] = [issue.to_dict() for issue in self.issues]
        return body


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


def canonical_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def payload_hash(raw: Any) -> str:
    return hashlib.sha256(canonical_json(raw).encode()).hexdigest()


def http_status_for(status: IngestStatus) -> int:
    return 422 if status == "rejected" else 200


def enforce_contract(adapter: ProviderAdapter, result: AdapterResult) -> AdapterResult:
    if result.status == "rejected":
        return result
    issues = list(result.issues)

    def violation(scope: Literal["sensor", "location"], index: int, message: str) -> None:
        issues.append(Issue("CONTRACT_VIOLATION", "error", scope, "$", message, reading_index=index))

    def check(kind: Literal["sensor", "location"], record: Any, index: int) -> Any:
        if record is None:
            return None
        errors = contract_errors(kind, record)
        provider = record.get("provider")
        if provider != adapter.provider:
            errors.append(f'provider is "{provider}", expected "{adapter.provider}"')
        if record.get("device_imei") != result.device.hardware_id:
            errors.append("device_imei does not match the delivery's device")
        if not errors:
            return record
        reasons = "; ".join(errors)
        violation(kind, index, f"{kind} record failed the PAXAFE contract: {reasons}")
        return None

    seen: set[int] = set()
    readings: list[NormalizedReading] = []
    for r in result.readings:
        if r.timestamp in seen:
            violation("sensor", r.index, "Another reading in this delivery has the same timestamp; reading dropped")
            continue
        seen.add(r.timestamp)
        sensor = check("sensor", r.sensor, r.index)
        location = check("location", r.location, r.index)
        if sensor or location:
            readings.append(replace(r, sensor=sensor, location=location))

    dropped_any = len(issues) > len(result.issues)
    status: Literal["accepted", "partial", "rejected"]
    if not readings:
        status = "rejected"
    elif dropped_any:
        status = "partial"
    else:
        status = result.status
    return replace(result, readings=readings, issues=issues, status=status)


@dataclass(frozen=True)
class Fix:
    latitude: float
    longitude: float
    timestamp: int
    accuracy: int | None


def movement_issue(prev: Fix, nxt: Fix, reading_index: int) -> Issue | None:
    slack_m = (prev.accuracy or 0) + (nxt.accuracy or 0)
    straight_line_km = haversine_km(prev.latitude, prev.longitude, nxt.latitude, nxt.longitude)
    distance_km = max(0.0, straight_line_km - slack_m / 1000)
    elapsed_ms = max(nxt.timestamp - prev.timestamp, MIN_SPEED_WINDOW_MS)
    speed_kmh = distance_km / (elapsed_ms / 3_600_000)
    if speed_kmh <= MAX_PLAUSIBLE_SPEED_KMH:
        return None
    return Issue(
        "IMPLAUSIBLE_MOVEMENT",
        "warning",
        "location",
        "Location",
        f"Moved {distance_km:.0f} km since {iso(prev.timestamp)} (~{speed_kmh:.0f} km/h); location flagged",
        {"distance_km": round(distance_km), "speed_kmh": round(speed_kmh)},
        reading_index,
    )


def movement_issues(conn: Conn, provider: str, hardware_id: str, readings: list[NormalizedReading]) -> list[Issue]:
    fixes = sorted((r for r in readings if r.location), key=lambda r: r.timestamp)
    if not fixes:
        return []
    last = conn.execute(
        "select latitude, longitude, recorded_at, location_accuracy_m from location_readings"
        " where device_imei = %s and provider = %s and recorded_at < %s order by recorded_at desc limit 1",
        [hardware_id, provider, to_datetime(fixes[0].timestamp)],
    ).fetchone()
    prev = None
    if last:
        prev = Fix(last["latitude"], last["longitude"], to_ms(last["recorded_at"]), last["location_accuracy_m"])

    issues = []
    for r in fixes:
        loc = r.location
        assert loc is not None
        nxt = Fix(loc["latitude"], loc["longitude"], loc["timestamp"], loc["location_accuracy"])
        if prev:
            issue = movement_issue(prev, nxt, r.index)
            if issue:
                issues.append(issue)
        prev = nxt
    return issues


KEY_COLUMNS = ("device_imei", "recorded_at", "provider")


def sensor_row(s: PxSensor, r: NormalizedReading) -> Json:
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
        "extras": r.extras,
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
        "street": address.get("street"),
        "locality": address.get("locality"),
        "state": address.get("state"),
        "country": address.get("country"),
        "postal_code": address.get("postal_code"),
        "full_address": address.get("full_address"),
        "battery_level": loc["battery_level"],
        "cellular_dbm": loc["cellular_dbm"],
        "wifi_access_points": loc["wifi_access_points"],
    }


@dataclass(frozen=True)
class PendingWrite:
    timestamp: int
    record: Json
    row: Json


def write_readings(conn: Conn, table: str, writes: list[PendingWrite], event_id: str) -> dict[int, WriteOutcome]:
    outcomes: dict[int, WriteOutcome] = {}
    if not writes:
        return outcomes

    names = list(writes[0].row)
    mutable = [n for n in names if n not in KEY_COLUMNS and n != "event_id"]
    column_list = ", ".join(names)
    assignments = ", ".join(f"{n} = excluded.{n}" for n in mutable)
    current = ", ".join(f"{table}.{n}" for n in mutable)
    incoming = ", ".join(f"excluded.{n}" for n in mutable)

    # First write wins: only the event that inserted a row may update it (reprocessing). xmax = 0 marks new rows.
    written = conn.execute(
        f"insert into {table} ({column_list})"
        f" select {column_list} from jsonb_populate_recordset(null::{table}, %s)"
        f" on conflict (device_imei, recorded_at, provider) do update set {assignments}"
        f" where {table}.event_id = excluded.event_id and ({current}) is distinct from ({incoming})"
        " returning recorded_at, (xmax = 0) as inserted",
        [Jsonb([w.row for w in writes])],
    ).fetchall()
    for row in written:
        outcomes[to_ms(row["recorded_at"])] = "inserted" if row["inserted"] else "updated"

    untouched = [w for w in writes if w.timestamp not in outcomes]
    if untouched:
        first = untouched[0].record
        existing = conn.execute(
            f"select recorded_at, event_id::text, px_payload from {table}"
            " where device_imei = %s and provider = %s and recorded_at = any(%s)",
            [first["device_imei"], first["provider"], [to_datetime(w.timestamp) for w in untouched]],
        ).fetchall()
        by_time = {to_ms(e["recorded_at"]): e for e in existing}
        for w in untouched:
            owner = by_time.get(w.timestamp)
            if owner and owner["event_id"] == event_id:
                outcomes[w.timestamp] = "unchanged"
            elif owner and owner["px_payload"] == w.record:
                outcomes[w.timestamp] = "duplicate"
            else:
                outcomes[w.timestamp] = "conflict"
    return outcomes


def flags_for(issues_by_reading: dict[int | None, list[Issue]], scope: str, index: int) -> list[str]:
    relevant = issues_by_reading.get(None, []) + issues_by_reading.get(index, [])
    flags: list[str] = []
    for issue in relevant:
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
    hardware_id = result.device.hardware_id
    if result.status == "rejected" or not hardware_id or not result.readings:
        return Persisted("rejected", [], issues)

    issues += movement_issues(conn, adapter.provider, hardware_id, result.readings)
    shipment_id = None
    if result.shipment:
        shipment_id = result.shipment.shipment_id
    issues_by_reading: dict[int | None, list[Issue]] = defaultdict(list)
    for issue in issues:
        issues_by_reading[issue.reading_index].append(issue)

    def common(record: Json, scope: str, index: int) -> Json:
        return {
            "device_imei": record["device_imei"],
            "recorded_at": iso(record["timestamp"]),
            "provider": record["provider"],
            "event_id": event_id,
            "shipment_id": shipment_id,
            "quality_flags": flags_for(issues_by_reading, scope, index),
            "transform_version": adapter.transform_version,
            "px_payload": record,
        }

    sensor_writes: list[PendingWrite] = []
    location_writes: list[PendingWrite] = []
    for r in result.readings:
        if r.sensor:
            record = dict(r.sensor)
            row = common(record, "sensor", r.index) | sensor_row(r.sensor, r)
            sensor_writes.append(PendingWrite(r.timestamp, record, row))
        if r.location:
            record = dict(r.location)
            row = common(record, "location", r.index) | location_row(r.location)
            location_writes.append(PendingWrite(r.timestamp, record, row))
    sensor_outcomes = write_readings(conn, "sensor_readings", sensor_writes, event_id)
    location_outcomes = write_readings(conn, "location_readings", location_writes, event_id)

    readings: list[Json] = []
    outcomes: list[WriteOutcome] = []
    stored_timestamps: list[int] = []
    scope: Scope
    for r in result.readings:
        sensor = sensor_outcomes.get(r.timestamp, "dropped")
        location = location_outcomes.get(r.timestamp, "dropped")
        outcomes += [sensor, location]
        if sensor in STORED or location in STORED:
            stored_timestamps.append(r.timestamp)
        for scope, outcome in (("sensor", sensor), ("location", location)):
            if outcome == "conflict":
                message = f"Another delivery already stored a different {scope} reading for this device and time; the first one is kept"
                issues.append(
                    Issue("READING_ALREADY_EXISTS", "warning", scope, "timestamp", message, reading_index=r.index)
                )
        readings.append(
            {
                "index": r.index,
                "timestamp": r.timestamp,
                "sensor": {"stored": sensor in STORED, "outcome": sensor, "data": r.sensor},
                "location": {"stored": location in STORED, "outcome": location, "data": r.location},
            }
        )

    if stored_timestamps:
        latest = to_datetime(max(stored_timestamps))
        upsert_device(conn, adapter, result, latest)
        upsert_shipment(conn, result, latest)

    status: IngestStatus
    if any(outcome in STORED for outcome in outcomes):
        status = result.status
    elif "conflict" in outcomes:
        status = "conflict"
    else:
        status = "duplicate"
    return Persisted(status, readings, issues)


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
    if result.readings:
        reading_at = to_datetime(max(r.timestamp for r in result.readings))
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


def lock_identical_deliveries(conn: Conn, provider: str, digest: str) -> None:
    conn.execute("select pg_advisory_xact_lock(hashtextextended(%s, 0))", [f"{provider}:{digest}"])


def ingest_payload(conn: Conn, adapter: ProviderAdapter, raw: Any, ctx: IngestContext) -> IngestResponse:
    started = time.monotonic()
    digest = payload_hash(raw)
    event_id = str(uuid7())
    response = IngestResponse(ctx.request_id, event_id, adapter.provider, "rejected")
    identity = {
        "id": event_id,
        "request_id": ctx.request_id,
        "api_client_id": ctx.api_client_id,
        "provider": adapter.provider,
        "payload_sha256": digest,
    }

    def elapsed_ms() -> int:
        return round((time.monotonic() - started) * 1000)

    try:
        with conn.transaction():
            set_timeouts(conn)
            lock_identical_deliveries(conn, adapter.provider, digest)
            prior = conn.execute(
                "select id::text from ingest_events where provider = %s and payload_sha256 = %s"
                " and status in ('accepted', 'partial') order by received_at limit 1",
                [adapter.provider, digest],
            ).fetchone()
            if prior:
                duplicate = {"status": "duplicate", "duplicate_of": prior["id"], "processing_ms": elapsed_ms()}
                insert_event(conn, identity | duplicate)
                return replace(response, status="duplicate", duplicate_of=prior["id"])

            now = ctx.now
            if now is None:
                now = now_ms()
            result = run_adapter(conn, adapter, raw, now)
            persisted = persist_result(conn, adapter, result, event_id)
            columns = event_columns(adapter, result, persisted)
            stored = {"raw_payload": Jsonb(raw), "processing_ms": elapsed_ms()}
            insert_event(conn, identity | columns | stored)
            return replace(response, status=persisted.status, readings=persisted.readings, issues=persisted.issues)
    except psycopg.Error as err:
        if not is_data_error(err):
            raise
        issue = Issue("UNSTORABLE_VALUE", "error", "payload", "$", f"The database refused a value: {err}")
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
