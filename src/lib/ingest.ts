import { createHash, randomUUID } from "node:crypto";
import { inTransaction, type Sql } from "./db/client";
import type { AdapterResult, NormalizedReading, ProviderAdapter } from "./providers/types";
import { contractErrors } from "./transform/contract";
import { haversineKm } from "./transform/numbers";
import type { Issue, IssueScope, PxLocation, PxSensor } from "./transform/types";

const MAX_PLAUSIBLE_SPEED_KMH = 1000;
const MIN_SPEED_WINDOW_MS = 60_000;
export const TX_STATEMENT_TIMEOUT = "10s";
export const TX_LOCK_TIMEOUT = "5s";

export type IngestStatus = "accepted" | "partial" | "duplicate" | "conflict" | "rejected";
export type WriteOutcome = "inserted" | "updated" | "unchanged" | "duplicate" | "conflict" | "dropped";

export interface RecordOutcome<T> {
  stored: boolean;
  outcome: WriteOutcome;
  data: T | null;
}

export interface ReadingOutcome {
  index: number;
  timestamp: number;
  sensor: RecordOutcome<PxSensor>;
  location: RecordOutcome<PxLocation>;
}

export interface IngestResponse {
  request_id: string;
  event_id: string;
  provider: string;
  status: IngestStatus;
  duplicate_of?: string;
  readings: ReadingOutcome[];
  issues: Issue[];
}

export interface IngestContext {
  requestId: string;
  apiClientId: string | null;
  now?: number;
}

interface Persisted {
  status: IngestStatus;
  readings: ReadingOutcome[];
  issues: Issue[];
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function payloadHash(raw: unknown): string {
  return createHash("sha256").update(canonicalJson(raw)).digest("hex");
}

export function httpStatusFor(status: IngestStatus): number {
  return status === "rejected" ? 422 : 200;
}

export function enforceContract(adapter: ProviderAdapter, result: AdapterResult): AdapterResult {
  if (result.status === "rejected") return result;
  const issues = [...result.issues];
  const violation = (scope: IssueScope, index: number, message: string) =>
    issues.push({ code: "CONTRACT_VIOLATION", severity: "error", scope, field: "$", message, reading_index: index });

  const check = <T extends PxSensor | PxLocation>(kind: "sensor" | "location", record: T | null, index: number): T | null => {
    if (!record) return null;
    const errors = contractErrors(kind, record);
    if (record.provider !== adapter.provider) errors.push(`provider is "${record.provider}", expected "${adapter.provider}"`);
    if (record.device_imei !== result.device.hardware_id) errors.push(`device_imei does not match the delivery's device`);
    if (errors.length === 0) return record;
    violation(kind, index, `${kind} record failed the PAXAFE contract: ${errors.join("; ")}`);
    return null;
  };

  const seen = new Set<number>();
  const readings: NormalizedReading[] = [];
  for (const r of result.readings) {
    if (seen.has(r.timestamp)) {
      violation("sensor", r.index, "Another reading in this delivery has the same timestamp; reading dropped");
      continue;
    }
    seen.add(r.timestamp);
    const checked = { ...r, sensor: check("sensor", r.sensor, r.index), location: check("location", r.location, r.index) };
    if (checked.sensor || checked.location) readings.push(checked);
  }

  const droppedAny = issues.length > result.issues.length;
  const status = readings.length === 0 ? "rejected" : droppedAny ? "partial" : result.status;
  return { ...result, readings, issues, status };
}

interface Fix {
  latitude: number;
  longitude: number;
  timestamp: number;
  accuracy: number | null;
}

export function movementIssue(prev: Fix, next: Fix, readingIndex: number): Issue | null {
  const slackKm = ((prev.accuracy ?? 0) + (next.accuracy ?? 0)) / 1000;
  const distanceKm = Math.max(0, haversineKm(prev.latitude, prev.longitude, next.latitude, next.longitude) - slackKm);
  const hours = Math.max(next.timestamp - prev.timestamp, MIN_SPEED_WINDOW_MS) / 3_600_000;
  const speedKmh = distanceKm / hours;
  if (speedKmh <= MAX_PLAUSIBLE_SPEED_KMH) return null;
  return {
    code: "IMPLAUSIBLE_MOVEMENT",
    severity: "warning",
    scope: "location",
    field: "Location",
    message: `Moved ${distanceKm.toFixed(0)} km since ${new Date(prev.timestamp).toISOString()} (~${speedKmh.toFixed(0)} km/h); location flagged`,
    value: { distance_km: Math.round(distanceKm), speed_kmh: Math.round(speedKmh) },
    reading_index: readingIndex,
  };
}

async function movementIssues(tx: Sql, provider: string, hardwareId: string, readings: NormalizedReading[]): Promise<Issue[]> {
  const fixes = readings.filter((r) => r.location).sort((a, b) => a.timestamp - b.timestamp);
  if (fixes.length === 0) return [];
  const [last] = await tx<{ latitude: number; longitude: number; recorded_at: Date; location_accuracy_m: number | null }[]>`
    select latitude, longitude, recorded_at, location_accuracy_m from location_readings
    where device_imei = ${hardwareId} and provider = ${provider} and recorded_at < ${new Date(fixes[0].timestamp)}
    order by recorded_at desc limit 1
  `;
  let prev: Fix | null = last
    ? { latitude: last.latitude, longitude: last.longitude, timestamp: last.recorded_at.getTime(), accuracy: last.location_accuracy_m }
    : null;
  const issues: Issue[] = [];
  for (const r of fixes) {
    const l = r.location!;
    const next = { latitude: l.latitude, longitude: l.longitude, timestamp: l.timestamp, accuracy: l.location_accuracy };
    const issue = prev && movementIssue(prev, next, r.index);
    if (issue) issues.push(issue);
    prev = next;
  }
  return issues;
}

const KEY_COLUMNS = ["device_imei", "recorded_at", "provider"];

const SENSOR_COLUMNS = {
  device_imei: "text", recorded_at: "timestamptz", provider: "text", event_id: "uuid", device_id: "text", device_type: "text",
  temperature_c: "numeric", probe_temperature_c: "numeric", humidity_pct: "numeric", light_lux: "numeric",
  accel_x: "numeric", accel_y: "numeric", accel_z: "numeric", accel_magnitude: "numeric", box_open: "boolean",
  shipment_id: "text", quality_flags: "text[]", extras: "jsonb", transform_version: "text", px_payload: "jsonb",
};

const LOCATION_COLUMNS = {
  device_imei: "text", recorded_at: "timestamptz", provider: "text", event_id: "uuid", device_id: "text", device_type: "text",
  latitude: "float8", longitude: "float8", altitude_m: "numeric", location_accuracy_m: "integer",
  location_accuracy_category: "text", location_source: "text", street: "text", locality: "text", state: "text",
  country: "text", postal_code: "text", full_address: "text", battery_level: "smallint", cellular_dbm: "numeric",
  wifi_access_points: "integer", shipment_id: "text", quality_flags: "text[]", transform_version: "text", px_payload: "jsonb",
};

function sensorRow(s: PxSensor, r: NormalizedReading) {
  return {
    device_id: s.device_id, device_type: s.type, temperature_c: s.temperature, probe_temperature_c: r.probe_temperature,
    humidity_pct: s.humidity, light_lux: s.light_level, accel_x: s.accelerometer?.x ?? null, accel_y: s.accelerometer?.y ?? null,
    accel_z: s.accelerometer?.z ?? null, accel_magnitude: s.accelerometer?.magnitude ?? null, box_open: s.box_open, extras: r.extras,
  };
}

function locationRow(l: PxLocation) {
  return {
    device_id: l.device_id, device_type: l.type, latitude: l.latitude, longitude: l.longitude, altitude_m: l.altitude,
    location_accuracy_m: l.location_accuracy, location_accuracy_category: l.location_accuracy_category,
    location_source: l.location_source, street: l.address?.street ?? null, locality: l.address?.locality ?? null,
    state: l.address?.state ?? null, country: l.address?.country ?? null, postal_code: l.address?.postal_code ?? null,
    full_address: l.address?.full_address ?? null, battery_level: l.battery_level, cellular_dbm: l.cellular_dbm,
    wifi_access_points: l.wifi_access_points,
  };
}

interface PendingWrite {
  timestamp: number;
  record: PxSensor | PxLocation;
  row: Record<string, unknown>;
}

// First write wins: a row is only ever updated by the event that inserted it (reprocessing), never by another.
// `xmax = 0` is true only for rows this statement inserted.
async function writeReadings(
  tx: Sql,
  table: "sensor_readings" | "location_readings",
  columns: Record<string, string>,
  writes: PendingWrite[],
  eventId: string,
): Promise<Map<number, WriteOutcome>> {
  const outcomes = new Map<number, WriteOutcome>();
  if (writes.length === 0) return outcomes;

  const names = Object.keys(columns);
  const mutable = names.filter((n) => !KEY_COLUMNS.includes(n) && n !== "event_id");
  const list = names.join(", ");
  const definition = names.map((n) => `${n} ${columns[n]}`).join(", ");
  const assignments = mutable.map((n) => `${n} = excluded.${n}`).join(", ");
  const current = mutable.map((n) => `${table}.${n}`).join(", ");
  const incoming = mutable.map((n) => `excluded.${n}`).join(", ");

  const written = await tx<{ recorded_at: Date; inserted: boolean }[]>`
    insert into ${tx(table)} (${tx.unsafe(list)})
    select ${tx.unsafe(list)} from jsonb_to_recordset(${tx.json(writes.map((w) => w.row) as never)}) as r(${tx.unsafe(definition)})
    on conflict (device_imei, recorded_at, provider) do update set ${tx.unsafe(assignments)}
    where ${tx(table)}.event_id = excluded.event_id and (${tx.unsafe(current)}) is distinct from (${tx.unsafe(incoming)})
    returning recorded_at, (xmax = 0) as inserted
  `;
  for (const w of written) outcomes.set(w.recorded_at.getTime(), w.inserted ? "inserted" : "updated");

  const untouched = writes.filter((w) => !outcomes.has(w.timestamp));
  if (untouched.length > 0) {
    const { device_imei, provider } = untouched[0].record;
    const existing = await tx<{ recorded_at: Date; event_id: string; px_payload: unknown }[]>`
      select recorded_at, event_id, px_payload from ${tx(table)}
      where device_imei = ${device_imei} and provider = ${provider}
        and recorded_at = any(${untouched.map((w) => new Date(w.timestamp).toISOString())}::timestamptz[])
    `;
    const byTime = new Map(existing.map((e) => [e.recorded_at.getTime(), e]));
    for (const w of untouched) {
      const owner = byTime.get(w.timestamp);
      const outcome = owner?.event_id === eventId ? "unchanged" : canonicalJson(owner?.px_payload) === canonicalJson(w.record) ? "duplicate" : "conflict";
      outcomes.set(w.timestamp, outcome);
    }
  }
  return outcomes;
}

function flagsFor(issues: Issue[], scope: "sensor" | "location", index: number): string[] {
  const relevant = issues.filter((i) => (i.scope === scope || i.scope === "payload") && (i.reading_index ?? index) === index);
  return [...new Set(relevant.map((i) => i.code))];
}

async function upsertDevice(tx: Sql, adapter: ProviderAdapter, result: AdapterResult) {
  const d = result.device;
  const latest = new Date(Math.max(...result.readings.map((r) => r.timestamp)));
  await tx`
    insert into devices (provider, device_imei, device_name, entity_name, account_id, last_reading_at)
    values (${adapter.provider}, ${d.hardware_id}, ${d.device_id}, ${d.entity_name}, ${d.account_id}, ${latest})
    on conflict (provider, device_imei) do update set
      device_name = case when excluded.last_reading_at >= coalesce(devices.last_reading_at, '-infinity')
                         then excluded.device_name else devices.device_name end,
      entity_name = coalesce(excluded.entity_name, devices.entity_name),
      account_id = coalesce(excluded.account_id, devices.account_id),
      last_seen_at = now(),
      last_reading_at = greatest(devices.last_reading_at, excluded.last_reading_at)
  `;
}

async function upsertShipment(tx: Sql, result: AdapterResult) {
  const s = result.shipment;
  if (!s) return;
  await tx`
    insert into shipments (
      shipment_id, public_shipment_id, description, carrier,
      ship_from_lat, ship_from_lng, ship_from_address, ship_to_lat, ship_to_lng, ship_to_address
    ) values (
      ${s.shipment_id}, ${s.public_shipment_id}, ${s.description}, ${s.carrier},
      ${s.ship_from?.latitude ?? null}, ${s.ship_from?.longitude ?? null}, ${s.ship_from?.address ?? null},
      ${s.ship_to?.latitude ?? null}, ${s.ship_to?.longitude ?? null}, ${s.ship_to?.address ?? null}
    )
    on conflict (shipment_id) do update set
      public_shipment_id = coalesce(excluded.public_shipment_id, shipments.public_shipment_id),
      description = coalesce(excluded.description, shipments.description),
      carrier = coalesce(excluded.carrier, shipments.carrier),
      ship_from_lat = coalesce(excluded.ship_from_lat, shipments.ship_from_lat),
      ship_from_lng = coalesce(excluded.ship_from_lng, shipments.ship_from_lng),
      ship_from_address = coalesce(excluded.ship_from_address, shipments.ship_from_address),
      ship_to_lat = coalesce(excluded.ship_to_lat, shipments.ship_to_lat),
      ship_to_lng = coalesce(excluded.ship_to_lng, shipments.ship_to_lng),
      ship_to_address = coalesce(excluded.ship_to_address, shipments.ship_to_address),
      last_seen_at = now()
  `;
}

const STORED: WriteOutcome[] = ["inserted", "updated", "unchanged"];

export async function persistResult(tx: Sql, adapter: ProviderAdapter, result: AdapterResult, eventId: string): Promise<Persisted> {
  const issues = [...result.issues];
  const hardwareId = result.device.hardware_id;
  if (result.status === "rejected" || !hardwareId || result.readings.length === 0) {
    return { status: "rejected", readings: [], issues };
  }

  issues.push(...(await movementIssues(tx, adapter.provider, hardwareId, result.readings)));

  const shipmentId = result.shipment?.shipment_id ?? null;
  const common = (record: PxSensor | PxLocation, scope: "sensor" | "location", index: number) => ({
    device_imei: record.device_imei,
    recorded_at: new Date(record.timestamp).toISOString(),
    provider: record.provider,
    event_id: eventId,
    shipment_id: shipmentId,
    quality_flags: flagsFor(issues, scope, index),
    transform_version: adapter.transformVersion,
    px_payload: record,
  });
  const sensorWrites = result.readings.flatMap((r) =>
    r.sensor ? [{ timestamp: r.timestamp, record: r.sensor, row: { ...common(r.sensor, "sensor", r.index), ...sensorRow(r.sensor, r) } }] : [],
  );
  const locationWrites = result.readings.flatMap((r) =>
    r.location ? [{ timestamp: r.timestamp, record: r.location, row: { ...common(r.location, "location", r.index), ...locationRow(r.location) } }] : [],
  );
  const sensorOutcomes = await writeReadings(tx, "sensor_readings", SENSOR_COLUMNS, sensorWrites, eventId);
  const locationOutcomes = await writeReadings(tx, "location_readings", LOCATION_COLUMNS, locationWrites, eventId);

  const readings = result.readings.map((r): ReadingOutcome => {
    const sensor = sensorOutcomes.get(r.timestamp) ?? "dropped";
    const location = locationOutcomes.get(r.timestamp) ?? "dropped";
    for (const [scope, outcome] of [["sensor", sensor], ["location", location]] as const) {
      if (outcome !== "conflict") continue;
      issues.push({
        code: "READING_ALREADY_EXISTS",
        severity: "warning",
        scope,
        field: "timestamp",
        message: `Another delivery already stored a different ${scope} reading for this device and time; the first one is kept`,
        reading_index: r.index,
      });
    }
    return {
      index: r.index,
      timestamp: r.timestamp,
      sensor: { stored: STORED.includes(sensor), outcome: sensor, data: r.sensor },
      location: { stored: STORED.includes(location), outcome: location, data: r.location },
    };
  });

  await upsertDevice(tx, adapter, result);
  await upsertShipment(tx, result);

  const outcomes = readings.flatMap((r) => [r.sensor.outcome, r.location.outcome]);
  const status: IngestStatus = outcomes.some((o) => STORED.includes(o))
    ? result.status
    : outcomes.includes("conflict")
      ? "conflict"
      : "duplicate";
  return { status, readings, issues };
}

async function uniqueHardwareIdForName(tx: Sql, adapter: ProviderAdapter, raw: unknown): Promise<string | null> {
  const name = adapter.identityLookup?.(raw);
  if (!name) return null;
  const matches = await tx<{ device_imei: string }[]>`
    select device_imei from devices where provider = ${adapter.provider} and device_name = ${name} limit 2
  `;
  return matches.length === 1 ? matches[0].device_imei : null;
}

export async function runAdapter(tx: Sql, adapter: ProviderAdapter, raw: unknown, now: number): Promise<AdapterResult> {
  const resolvedHardwareId = await uniqueHardwareIdForName(tx, adapter, raw);
  return enforceContract(adapter, adapter.transform(raw, { now, resolvedHardwareId }));
}

export function eventColumns(tx: Sql, adapter: ProviderAdapter, result: AdapterResult, persisted: Persisted) {
  const times = result.readings.map((r) => r.timestamp);
  return {
    status: persisted.status,
    issues: tx.json(persisted.issues as never),
    transform_version: adapter.transformVersion,
    device_imei: result.device.hardware_id,
    device_name: result.device.device_id,
    account_id: result.device.account_id,
    shipment_id: result.shipment?.shipment_id ?? null,
    reading_at: times.length ? new Date(Math.max(...times)) : null,
  };
}

function isDataError(err: unknown): boolean {
  const code = (err as { code?: unknown })?.code;
  return typeof code === "string" && (code.startsWith("22") || code === "23514");
}

export async function ingestPayload(sql: Sql, adapter: ProviderAdapter, raw: unknown, ctx: IngestContext): Promise<IngestResponse> {
  const started = Date.now();
  const hash = payloadHash(raw);
  const id = randomUUID();
  const base = { request_id: ctx.requestId, event_id: id, provider: adapter.provider };
  const identity = { id, request_id: ctx.requestId, api_client_id: ctx.apiClientId, provider: adapter.provider, payload_sha256: hash };

  try {
    return await inTransaction(sql, async (tx): Promise<IngestResponse> => {
      // Identical deliveries racing each other queue here, so exactly one of them is processed.
      await tx`
        select set_config('statement_timeout', ${TX_STATEMENT_TIMEOUT}, true), set_config('lock_timeout', ${TX_LOCK_TIMEOUT}, true),
               pg_advisory_xact_lock(hashtextextended(${`${adapter.provider}:${hash}`}, 0))
      `;
      const [prior] = await tx<{ id: string }[]>`
        select id from ingest_events
        where provider = ${adapter.provider} and payload_sha256 = ${hash} and status in ('accepted', 'partial')
        order by received_at limit 1
      `;
      if (prior) {
        await tx`insert into ingest_events ${tx({ ...identity, status: "duplicate", duplicate_of: prior.id, processing_ms: Date.now() - started })}`;
        return { ...base, status: "duplicate", duplicate_of: prior.id, readings: [], issues: [] };
      }

      const result = await runAdapter(tx, adapter, raw, ctx.now ?? Date.now());
      const persisted = await persistResult(tx, adapter, result, id);
      await tx`insert into ingest_events ${tx({
        ...identity,
        ...eventColumns(tx, adapter, result, persisted),
        raw_payload: tx.json(raw as never),
        processing_ms: Date.now() - started,
      })}`;
      return { ...base, status: persisted.status, readings: persisted.readings, issues: persisted.issues };
    });
  } catch (err) {
    if (!isDataError(err)) throw err;
    const issues: Issue[] = [
      { code: "UNSTORABLE_VALUE", severity: "error", scope: "payload", field: "$", message: `The database refused a value: ${(err as Error).message}` },
    ];
    await sql`insert into ingest_events ${sql({ ...identity, status: "rejected", raw_payload: sql.json(raw as never), issues: sql.json(issues as never) })}`;
    return { ...base, status: "rejected", readings: [], issues };
  }
}

export async function recordUnparseableBody(sql: Sql, provider: string, body: string, ctx: IngestContext, message: string): Promise<string> {
  const id = randomUUID();
  const issues: Issue[] = [{ code: "INVALID_PAYLOAD", severity: "error", scope: "payload", field: "$", message }];
  await sql`insert into ingest_events ${sql({
    id,
    request_id: ctx.requestId,
    api_client_id: ctx.apiClientId,
    provider,
    raw_body: body.slice(0, 65_536).replaceAll("\0", "\\u0000"),
    status: "rejected",
    issues: sql.json(issues as never),
  })}`;
  return id;
}
