import { createHash, randomUUID } from "node:crypto";
import type { Sql } from "./db/client";
import type { AdapterResult, NormalizedReading, ProviderAdapter } from "./providers/types";
import { validateContract } from "./transform/contract";
import { haversineKm } from "./transform/numbers";
import type { Issue, PxLocation, PxSensor } from "./transform/types";

/** Faster than any real cold-chain mode, airfreight included (~900 km/h cruise). */
export const MAX_PLAUSIBLE_SPEED_KMH = 1000;
/** Below this time gap, speed is computed over this floor so jitter between near-simultaneous fixes is not flagged. */
const MIN_SPEED_WINDOW_MS = 60_000;

export type IngestStatus = "accepted" | "partial" | "duplicate" | "rejected";

/**
 * inserted   new row
 * updated    row from this same event regenerated (reprocessing)
 * unchanged  row from this same event, identical (reprocessing)
 * conflict   another event already owns this device + timestamp (first write wins)
 * dropped    the record was not produced, or failed the PAXAFE contract
 */
export type WriteOutcome = "inserted" | "updated" | "unchanged" | "conflict" | "dropped";

export interface RecordOutcome<T> {
  stored: boolean;
  outcome: WriteOutcome;
  data: T | null;
}

export interface ReadingOutcome {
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

/** postgres.js types TransactionSql without its tagged-template call signature; at runtime it is a full Sql. */
type Tx = Sql;

/* --------------------------------- hashing -------------------------------- */

/** Key-order-independent JSON, so semantically identical retries hash identically. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.keys(value as Record<string, unknown>)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function payloadHash(raw: unknown): string {
  return createHash("sha256").update(canonicalJson(raw)).digest("hex");
}

export function httpStatusFor(status: IngestStatus): number {
  return status === "rejected" ? 422 : 200;
}

/* ------------------------------ transform step ----------------------------- */

/**
 * Drop any record that does not satisfy the published PAXAFE schema (defence
 * against adapter bugs) or that claims a different provider than the adapter
 * that produced it.
 */
export function enforceContract(adapter: ProviderAdapter, result: AdapterResult): AdapterResult {
  if (result.status === "rejected") return result;
  const issues = [...result.issues];
  let droppedAny = false;

  const check = <T extends PxSensor | PxLocation>(kind: "sensor" | "location", rec: T | null, i: number): T | null => {
    if (!rec) return null;
    const errors = [...validateContract(kind, rec).errors];
    if (rec.provider !== adapter.provider) errors.push(`provider is "${rec.provider}", expected "${adapter.provider}"`);
    if (errors.length === 0) return rec;
    issues.push({
      code: "CONTRACT_VIOLATION",
      severity: "error",
      scope: kind,
      field: "$",
      message: `${kind} record failed PAXAFE schema: ${errors.join("; ")}`,
      reading_index: i,
    });
    console.error(JSON.stringify({ level: "error", msg: `px ${kind} contract violation`, provider: adapter.provider, errors }));
    droppedAny = true;
    return null;
  };

  const readings = result.readings
    .map((r, i) => ({ ...r, sensor: check("sensor", r.sensor, i), location: check("location", r.location, i) }))
    .filter((r) => r.sensor || r.location);

  const status = readings.length === 0 ? "rejected" : droppedAny ? "partial" : result.status;
  return { ...result, readings, issues, status };
}

/* -------------------------------- persistence ------------------------------ */

function flagsFor(issues: Issue[], scope: "sensor" | "location", index: number): string[] {
  return [
    ...new Set(
      issues
        .filter((i) => (i.scope === scope || i.scope === "payload") && (i.reading_index === undefined || i.reading_index === index))
        .map((i) => i.code),
    ),
  ];
}

async function resolveHardwareId(tx: Tx, adapter: ProviderAdapter, raw: unknown): Promise<string | null> {
  const name = adapter.identityLookup?.(raw);
  if (!name) return null;
  const matches = await tx<{ device_imei: string }[]>`
    select device_imei from devices where provider = ${adapter.provider} and device_name = ${name} limit 2
  `;
  // Only resolve when unambiguous: two devices sharing a name means we cannot know which one this is.
  return matches.length === 1 ? matches[0].device_imei : null;
}

async function upsertDevice(tx: Tx, adapter: ProviderAdapter, result: AdapterResult, latest: Date) {
  const d = result.device;
  await tx`
    insert into devices (provider, device_imei, device_name, entity_name, account_id, last_reading_at)
    values (${adapter.provider}, ${d.hardware_id}, ${d.device_id}, ${d.entity_name}, ${d.account_id}, ${latest})
    on conflict (provider, device_imei) do update set
      -- Names can be reprogrammed: only a newer reading may rename the device.
      device_name = case when excluded.last_reading_at >= coalesce(devices.last_reading_at, '-infinity')
                         then excluded.device_name else devices.device_name end,
      entity_name = coalesce(excluded.entity_name, devices.entity_name),
      account_id = coalesce(excluded.account_id, devices.account_id),
      last_seen_at = now(),
      last_reading_at = greatest(devices.last_reading_at, excluded.last_reading_at)
  `;
}

async function upsertShipment(tx: Tx, result: AdapterResult) {
  const ship = result.shipment;
  if (!ship) return;
  await tx`
    insert into shipments (
      shipment_id, public_shipment_id, description, carrier,
      ship_from_lat, ship_from_lng, ship_from_address, ship_to_lat, ship_to_lng, ship_to_address
    ) values (
      ${ship.shipment_id}, ${ship.public_shipment_id}, ${ship.description}, ${ship.carrier},
      ${ship.ship_from?.latitude ?? null}, ${ship.ship_from?.longitude ?? null}, ${ship.ship_from?.address ?? null},
      ${ship.ship_to?.latitude ?? null}, ${ship.ship_to?.longitude ?? null}, ${ship.ship_to?.address ?? null}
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

/**
 * Movement plausibility vs. the device's previous fix. Flagged, not dropped:
 * either fix could be the wrong one, and an analyst needs to see both.
 */
async function movementIssue(tx: Tx, location: PxLocation, index: number): Promise<Issue | null> {
  const [prev] = await tx<{ latitude: number; longitude: number; recorded_at: Date; location_accuracy_m: number | null }[]>`
    select latitude, longitude, recorded_at, location_accuracy_m
    from location_readings
    where provider = ${location.provider} and device_imei = ${location.device_imei}
      and recorded_at < ${new Date(location.timestamp)}
    order by recorded_at desc
    limit 1
  `;
  if (!prev) return null;
  const slackKm = ((prev.location_accuracy_m ?? 0) + (location.location_accuracy ?? 0)) / 1000;
  const distanceKm = Math.max(0, haversineKm(prev.latitude, prev.longitude, location.latitude, location.longitude) - slackKm);
  const dtMs = Math.max(location.timestamp - prev.recorded_at.getTime(), MIN_SPEED_WINDOW_MS);
  const speedKmh = distanceKm / (dtMs / 3_600_000);
  if (speedKmh <= MAX_PLAUSIBLE_SPEED_KMH) return null;
  return {
    code: "IMPLAUSIBLE_MOVEMENT",
    severity: "warning",
    scope: "location",
    field: "Location",
    message: `Moved ${distanceKm.toFixed(0)} km since ${prev.recorded_at.toISOString()} (~${speedKmh.toFixed(0)} km/h); location flagged`,
    value: { distance_km: Math.round(distanceKm), speed_kmh: Math.round(speedKmh) },
    reading_index: index,
  };
}

/** When the guarded upsert returned no row, find out whether this event owns the existing row. */
async function ownerOutcome(tx: Tx, table: "sensor_readings" | "location_readings", rec: PxSensor | PxLocation, eventId: string): Promise<WriteOutcome> {
  const [row] = await tx<{ event_id: string }[]>`
    select event_id from ${tx(table)}
    where device_imei = ${rec.device_imei} and recorded_at = ${new Date(rec.timestamp)} and provider = ${rec.provider}
  `;
  return row?.event_id === eventId ? "unchanged" : "conflict";
}

/*
 * Reading writes use one guarded upsert for both first-time ingest and
 * reprocessing:
 *   - no row for (device, time)             -> insert
 *   - row owned by THIS event, content new  -> update (reprocessing after a mapping change)
 *   - row owned by another event            -> untouched (first write wins)
 * `xmax = 0` distinguishes inserted from updated rows.
 */
async function writeSensor(
  tx: Tx,
  s: PxSensor,
  r: NormalizedReading,
  eventId: string,
  shipmentId: string | null,
  flags: string[],
  version: string,
): Promise<WriteOutcome> {
  const rows = await tx<{ inserted: boolean }[]>`
    insert into sensor_readings (
      event_id, device_imei, device_id, provider, device_type, recorded_at,
      temperature_c, probe_temperature_c, humidity_pct, light_lux,
      accel_x, accel_y, accel_z, accel_magnitude, box_open, shipment_id,
      quality_flags, extras, transform_version, px_payload
    ) values (
      ${eventId}, ${s.device_imei}, ${s.device_id}, ${s.provider}, ${s.type}, ${new Date(s.timestamp)},
      ${s.temperature}, ${r.probe_temperature}, ${s.humidity}, ${s.light_level},
      ${s.accelerometer?.x ?? null}, ${s.accelerometer?.y ?? null}, ${s.accelerometer?.z ?? null},
      ${s.accelerometer?.magnitude ?? null}, ${s.box_open}, ${shipmentId},
      ${flags}::text[], ${tx.json(r.extras as never)}, ${version}, ${tx.json(s as never)}
    )
    on conflict on constraint sensor_readings_device_time_key do update set
      device_id = excluded.device_id, temperature_c = excluded.temperature_c,
      probe_temperature_c = excluded.probe_temperature_c, humidity_pct = excluded.humidity_pct,
      light_lux = excluded.light_lux, accel_x = excluded.accel_x, accel_y = excluded.accel_y,
      accel_z = excluded.accel_z, accel_magnitude = excluded.accel_magnitude, box_open = excluded.box_open,
      shipment_id = excluded.shipment_id, quality_flags = excluded.quality_flags, extras = excluded.extras,
      transform_version = excluded.transform_version, px_payload = excluded.px_payload
    where sensor_readings.event_id = excluded.event_id
      and (sensor_readings.px_payload, sensor_readings.quality_flags, sensor_readings.extras,
           sensor_readings.probe_temperature_c, sensor_readings.transform_version)
          is distinct from
          (excluded.px_payload, excluded.quality_flags, excluded.extras,
           excluded.probe_temperature_c, excluded.transform_version)
    returning (xmax = 0) as inserted
  `;
  if (rows.length > 0) return rows[0].inserted ? "inserted" : "updated";
  return ownerOutcome(tx, "sensor_readings", s, eventId);
}

async function writeLocation(
  tx: Tx,
  l: PxLocation,
  eventId: string,
  shipmentId: string | null,
  flags: string[],
  version: string,
): Promise<WriteOutcome> {
  const rows = await tx<{ inserted: boolean }[]>`
    insert into location_readings (
      event_id, device_imei, device_id, provider, device_type, recorded_at,
      latitude, longitude, altitude_m, location_accuracy_m, location_accuracy_category, location_source,
      street, locality, state, country, postal_code, full_address,
      battery_level, cellular_dbm, wifi_access_points, shipment_id, quality_flags, transform_version, px_payload
    ) values (
      ${eventId}, ${l.device_imei}, ${l.device_id}, ${l.provider}, ${l.type}, ${new Date(l.timestamp)},
      ${l.latitude}, ${l.longitude}, ${l.altitude}, ${l.location_accuracy}, ${l.location_accuracy_category},
      ${l.location_source}, ${l.address?.street ?? null}, ${l.address?.locality ?? null},
      ${l.address?.state ?? null}, ${l.address?.country ?? null}, ${l.address?.postal_code ?? null},
      ${l.address?.full_address ?? null}, ${l.battery_level}, ${l.cellular_dbm}, ${l.wifi_access_points},
      ${shipmentId}, ${flags}::text[], ${version}, ${tx.json(l as never)}
    )
    on conflict on constraint location_readings_device_time_key do update set
      device_id = excluded.device_id, latitude = excluded.latitude, longitude = excluded.longitude,
      altitude_m = excluded.altitude_m, location_accuracy_m = excluded.location_accuracy_m,
      location_accuracy_category = excluded.location_accuracy_category, location_source = excluded.location_source,
      street = excluded.street, locality = excluded.locality, state = excluded.state, country = excluded.country,
      postal_code = excluded.postal_code, full_address = excluded.full_address,
      battery_level = excluded.battery_level, cellular_dbm = excluded.cellular_dbm,
      wifi_access_points = excluded.wifi_access_points, shipment_id = excluded.shipment_id,
      quality_flags = excluded.quality_flags, transform_version = excluded.transform_version,
      px_payload = excluded.px_payload
    where location_readings.event_id = excluded.event_id
      and (location_readings.px_payload, location_readings.quality_flags, location_readings.transform_version)
          is distinct from (excluded.px_payload, excluded.quality_flags, excluded.transform_version)
    returning (xmax = 0) as inserted
  `;
  if (rows.length > 0) return rows[0].inserted ? "inserted" : "updated";
  return ownerOutcome(tx, "location_readings", l, eventId);
}

const STORED: WriteOutcome[] = ["inserted", "updated", "unchanged"];

/**
 * Persist an adapter result for `eventId` (new or existing): device, shipment,
 * readings. Shared by first-time ingest and reprocessing. Returns per-reading
 * outcomes, the final status, and the issue list (adapter issues plus any
 * raised here).
 */
export async function persistResult(tx: Tx, adapter: ProviderAdapter, result: AdapterResult, eventId: string) {
  const issues = [...result.issues];
  if (result.status === "rejected" || !result.device.hardware_id || result.readings.length === 0) {
    return { status: "rejected" as IngestStatus, readings: [] as ReadingOutcome[], issues };
  }

  // Chronological order, so movement checks within one delivery see earlier fixes.
  const ordered = result.readings.map((r, i) => ({ r, i })).sort((a, b) => a.r.timestamp - b.r.timestamp);
  const latest = new Date(ordered[ordered.length - 1].r.timestamp);
  await upsertDevice(tx, adapter, result, latest);
  await upsertShipment(tx, result);
  const shipmentId = result.shipment?.shipment_id ?? null;

  const outcomes: ReadingOutcome[] = new Array(result.readings.length);
  for (const { r, i } of ordered) {
    if (r.location) {
      const moved = await movementIssue(tx, r.location, i);
      if (moved) issues.push(moved);
    }
    const sensorOutcome: WriteOutcome = r.sensor
      ? await writeSensor(tx, r.sensor, r, eventId, shipmentId, flagsFor(issues, "sensor", i), adapter.transformVersion)
      : "dropped";
    const locationOutcome: WriteOutcome = r.location
      ? await writeLocation(tx, r.location, eventId, shipmentId, flagsFor(issues, "location", i), adapter.transformVersion)
      : "dropped";

    for (const [kind, outcome] of [
      ["sensor", sensorOutcome],
      ["location", locationOutcome],
    ] as const) {
      if (outcome === "conflict") {
        issues.push({
          code: "READING_ALREADY_EXISTS",
          severity: "warning",
          scope: kind,
          field: "timestamp",
          message: `A ${kind} reading for this device and timestamp already exists from another delivery; the first one received is kept`,
          reading_index: i,
        });
      }
    }

    outcomes[i] = {
      timestamp: r.timestamp,
      sensor: { stored: STORED.includes(sensorOutcome), outcome: sensorOutcome, data: r.sensor },
      location: { stored: STORED.includes(locationOutcome), outcome: locationOutcome, data: r.location },
    };
  }

  const anyStored = outcomes.some((o) => o.sensor.stored || o.location.stored);
  const status: IngestStatus = anyStored ? result.status : "duplicate";
  return { status, readings: outcomes, issues };
}

/** Summary columns kept on ingest_events for filtering. */
export function eventSummary(result: AdapterResult) {
  const ts = result.readings.map((r) => r.timestamp);
  return {
    device_imei: result.device.hardware_id,
    device_name: result.device.device_id,
    account_id: result.device.account_id,
    shipment_id: result.shipment?.shipment_id ?? null,
    reading_at: ts.length ? new Date(Math.max(...ts)) : null,
  };
}

/** Run the adapter (with device-registry lookup) and the contract guard. */
export async function runAdapter(tx: Tx, adapter: ProviderAdapter, raw: unknown, now: number): Promise<AdapterResult> {
  const resolvedHardwareId = await resolveHardwareId(tx, adapter, raw);
  return enforceContract(adapter, adapter.transform(raw, { now, resolvedHardwareId }));
}

/* ---------------------------------- entry --------------------------------- */

/**
 * Process one delivery end to end in a single transaction:
 *   1. serialize on (provider, payload hash) and short-circuit exact replays
 *   2. adapter transform (+ device-registry lookup) and PAXAFE contract guard
 *   3. persist the raw event, device, shipment and readings
 * Rejected payloads are still persisted (status = rejected): nothing a partner
 * sends is silently lost, and it can be reprocessed later.
 */
export async function ingestPayload(sql: Sql, adapter: ProviderAdapter, raw: unknown, ctx: IngestContext): Promise<IngestResponse> {
  const started = Date.now();
  const hash = payloadHash(raw);
  const eventId = randomUUID();
  const base = { request_id: ctx.requestId, event_id: eventId, provider: adapter.provider };

  return sql.begin(async (transaction) => {
    const tx = transaction as unknown as Tx;
    // Concurrent identical deliveries queue here instead of racing.
    await tx`select pg_advisory_xact_lock(hashtextextended(${`${adapter.provider}:${hash}`}, 0))`;

    const [prior] = await tx<{ id: string }[]>`
      select id from ingest_events
      where provider = ${adapter.provider} and payload_sha256 = ${hash} and status in ('accepted', 'partial')
      order by received_at
      limit 1
    `;
    if (prior) {
      await tx`
        insert into ingest_events (id, request_id, api_client_id, provider, payload_sha256, status, duplicate_of, processing_ms)
        values (${eventId}, ${ctx.requestId}, ${ctx.apiClientId}, ${adapter.provider}, ${hash}, 'duplicate', ${prior.id}, ${Date.now() - started})
      `;
      return { ...base, status: "duplicate", duplicate_of: prior.id, readings: [], issues: [] } satisfies IngestResponse;
    }

    const result = await runAdapter(tx, adapter, raw, ctx.now ?? Date.now());
    const summary = eventSummary(result);

    // Insert first (readings reference it), finalize status at the end.
    await tx`
      insert into ingest_events (
        id, request_id, api_client_id, provider, payload_sha256, raw_payload, status, transform_version,
        device_imei, device_name, account_id, shipment_id, reading_at, issues
      ) values (
        ${eventId}, ${ctx.requestId}, ${ctx.apiClientId}, ${adapter.provider}, ${hash}, ${tx.json(raw as never)},
        'processing', ${adapter.transformVersion}, ${summary.device_imei}, ${summary.device_name}, ${summary.account_id},
        ${summary.shipment_id}, ${summary.reading_at}, '[]'::jsonb
      )
    `;

    const persisted = await persistResult(tx, adapter, result, eventId);

    await tx`
      update ingest_events
      set status = ${persisted.status}, issues = ${tx.json(persisted.issues as never)}, processing_ms = ${Date.now() - started}
      where id = ${eventId}
    `;
    return { ...base, status: persisted.status, readings: persisted.readings, issues: persisted.issues } satisfies IngestResponse;
  }) as Promise<IngestResponse>;
}

/** Bodies that are not valid JSON are still logged, so partner integration bugs are diagnosable. */
export async function recordUnparseableBody(
  sql: Sql,
  provider: string,
  body: string,
  ctx: IngestContext,
  message: string,
): Promise<string> {
  const id = randomUUID();
  const issues: Issue[] = [{ code: "INVALID_PAYLOAD", severity: "error", scope: "payload", field: "$", message }];
  await sql`
    insert into ingest_events (id, request_id, api_client_id, provider, raw_body, status, issues)
    values (${id}, ${ctx.requestId}, ${ctx.apiClientId}, ${provider}, ${body.slice(0, 65_536)}, 'rejected', ${sql.json(issues as never)})
  `;
  return id;
}
