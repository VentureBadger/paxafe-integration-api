import { createHash, randomUUID } from "node:crypto";
import type { Sql } from "./db/client";
import { validateContract } from "./transform/contract";
import { haversineKm } from "./transform/numbers";
import { deviceNameNeedingImeiLookup, transformTive } from "./transform/tive";
import { PROVIDER, type Issue, type PxLocation, type PxSensor, type TransformResult } from "./transform/types";

/** Faster than any real cold-chain mode, airfreight included (~900 km/h cruise). */
export const MAX_PLAUSIBLE_SPEED_KMH = 1000;
/** Below this time gap, speed is computed over this floor so GPS jitter between near-simultaneous fixes is not flagged. */
const MIN_SPEED_WINDOW_MS = 60_000;

export type IngestStatus = "accepted" | "partial" | "duplicate" | "rejected";

export interface RecordOutcome<T> {
  stored: boolean;
  data: T | null;
}

export interface IngestResponse {
  request_id: string;
  event_id: string;
  status: IngestStatus;
  duplicate_of?: string;
  sensor: RecordOutcome<PxSensor>;
  location: RecordOutcome<PxLocation>;
  issues: Issue[];
}

export interface IngestContext {
  requestId: string;
  apiClientId: string | null;
  now?: number;
}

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

function flagsFor(issues: Issue[], scope: "sensor" | "location"): string[] {
  return [...new Set(issues.filter((i) => i.scope === scope || i.scope === "payload").map((i) => i.code))];
}

/** Drop any record that does not satisfy the published PAXAFE schema (defence against transform bugs). */
function enforceContract(result: TransformResult): TransformResult {
  const issues = [...result.issues];
  let { sensor, location } = result;
  if (sensor) {
    const check = validateContract("sensor", sensor);
    if (!check.valid) {
      issues.push({
        code: "CONTRACT_VIOLATION",
        severity: "error",
        scope: "sensor",
        field: "$",
        message: `Sensor record failed PAXAFE schema: ${check.errors.join("; ")}`,
      });
      console.error(JSON.stringify({ level: "error", msg: "px sensor contract violation", errors: check.errors }));
      sensor = null;
    }
  }
  if (location) {
    const check = validateContract("location", location);
    if (!check.valid) {
      issues.push({
        code: "CONTRACT_VIOLATION",
        severity: "error",
        scope: "location",
        field: "$",
        message: `Location record failed PAXAFE schema: ${check.errors.join("; ")}`,
      });
      console.error(JSON.stringify({ level: "error", msg: "px location contract violation", errors: check.errors }));
      location = null;
    }
  }
  const status = !sensor && !location ? "rejected" : sensor && location ? "accepted" : "partial";
  return { ...result, sensor, location, issues, status: result.status === "rejected" ? "rejected" : status };
}

/**
 * Process one Tive payload end to end in a single transaction:
 *   1. serialize on the payload hash and short-circuit exact replays (webhook retries)
 *   2. resolve a missing IMEI from the device registry
 *   3. transform + validate against the PAXAFE contract
 *   4. persist the raw event, device, shipment, and the normalized readings
 *
 * Rejected payloads are still persisted (status = rejected), so nothing a
 * partner sends us is ever silently lost.
 */
export async function ingestTivePayload(sql: Sql, raw: unknown, ctx: IngestContext): Promise<IngestResponse> {
  const started = Date.now();
  const hash = payloadHash(raw);
  const eventId = randomUUID();

  return sql.begin(async (transaction) => {
    // postgres.js types TransactionSql without its tagged-template call signature
    // (a known typing gap); at runtime it is a full Sql instance.
    const tx = transaction as unknown as Sql;
    // Concurrent identical deliveries queue here instead of racing.
    await tx`select pg_advisory_xact_lock(hashtextextended(${hash}, 0))`;

    const [prior] = await tx<{ id: string }[]>`
      select id from ingest_events
      where payload_sha256 = ${hash} and status in ('accepted', 'partial')
      order by received_at
      limit 1
    `;
    if (prior) {
      await tx`
        insert into ingest_events (id, request_id, api_client_id, provider, payload_sha256, status, duplicate_of, processing_ms)
        values (${eventId}, ${ctx.requestId}, ${ctx.apiClientId}, ${PROVIDER}, ${hash}, 'duplicate', ${prior.id}, ${Date.now() - started})
      `;
      return {
        request_id: ctx.requestId,
        event_id: eventId,
        status: "duplicate",
        duplicate_of: prior.id,
        sensor: { stored: false, data: null },
        location: { stored: false, data: null },
        issues: [],
      } satisfies IngestResponse;
    }

    let resolvedImei: string | null = null;
    const lookupName = deviceNameNeedingImeiLookup(raw);
    if (lookupName) {
      const matches = await tx<{ device_imei: string }[]>`
        select device_imei from devices where provider = ${PROVIDER} and device_name = ${lookupName} limit 2
      `;
      // Only resolve when unambiguous: two devices sharing a name means we cannot know which one this is.
      if (matches.length === 1) resolvedImei = matches[0].device_imei;
    }

    const result = enforceContract(transformTive(raw, { resolvedImei, now: ctx.now }));
    const { meta } = result;
    const issues = [...result.issues];
    const readingAt = meta.timestamp_ms !== null ? new Date(meta.timestamp_ms) : null;

    await tx`
      insert into ingest_events (
        id, request_id, api_client_id, provider, payload_sha256, raw_payload, status,
        device_imei, device_name, account_id, shipment_id, reading_at, issues
      ) values (
        ${eventId}, ${ctx.requestId}, ${ctx.apiClientId}, ${PROVIDER}, ${hash}, ${tx.json(raw as never)},
        ${result.status === "rejected" ? "rejected" : "processing"},
        ${meta.device_imei}, ${meta.device_name}, ${meta.account_id}, ${meta.shipment?.shipment_id ?? null},
        ${readingAt}, ${tx.json(issues as never)}
      )
    `;

    if (result.status === "rejected") {
      await tx`update ingest_events set processing_ms = ${Date.now() - started} where id = ${eventId}`;
      return {
        request_id: ctx.requestId,
        event_id: eventId,
        status: "rejected",
        sensor: { stored: false, data: null },
        location: { stored: false, data: null },
        issues,
      } satisfies IngestResponse;
    }

    const imei = meta.device_imei!;
    await tx`
      insert into devices (device_imei, device_name, entity_name, account_id, provider, last_reading_at)
      values (${imei}, ${meta.device_name}, ${meta.entity_name}, ${meta.account_id}, ${PROVIDER}, ${readingAt})
      on conflict (device_imei) do update set
        -- DeviceName can be reprogrammed: only a newer reading may rename the device.
        device_name = case when excluded.last_reading_at >= coalesce(devices.last_reading_at, '-infinity')
                           then excluded.device_name else devices.device_name end,
        entity_name = coalesce(excluded.entity_name, devices.entity_name),
        account_id = coalesce(excluded.account_id, devices.account_id),
        last_seen_at = now(),
        last_reading_at = greatest(devices.last_reading_at, excluded.last_reading_at)
    `;

    const ship = meta.shipment;
    if (ship) {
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

    // Movement plausibility vs. the device's previous fix. Flagged, not dropped:
    // either fix could be the wrong one, and an analyst needs to see both.
    const location = result.location;
    if (location) {
      const [prev] = await tx<{ latitude: number; longitude: number; recorded_at: Date; location_accuracy_m: number | null }[]>`
        select latitude, longitude, recorded_at, location_accuracy_m
        from location_readings
        where provider = ${PROVIDER} and device_imei = ${imei} and recorded_at < ${readingAt}
        order by recorded_at desc
        limit 1
      `;
      if (prev) {
        const slackKm = ((prev.location_accuracy_m ?? 0) + (location.location_accuracy ?? 0)) / 1000;
        const distanceKm = Math.max(0, haversineKm(prev.latitude, prev.longitude, location.latitude, location.longitude) - slackKm);
        const dtMs = Math.max(location.timestamp - prev.recorded_at.getTime(), MIN_SPEED_WINDOW_MS);
        const speedKmh = distanceKm / (dtMs / 3_600_000);
        if (speedKmh > MAX_PLAUSIBLE_SPEED_KMH) {
          issues.push({
            code: "IMPLAUSIBLE_MOVEMENT",
            severity: "warning",
            scope: "location",
            field: "Location",
            message: `Moved ${distanceKm.toFixed(0)} km since ${prev.recorded_at.toISOString()} (~${speedKmh.toFixed(0)} km/h); location flagged`,
            value: { distance_km: Math.round(distanceKm), speed_kmh: Math.round(speedKmh) },
          });
        }
      }
    }

    const shipmentId = ship?.shipment_id ?? null;
    let sensorStored = false;
    let locationStored = false;

    if (result.sensor) {
      const s = result.sensor;
      const rows = await tx`
        insert into sensor_readings (
          event_id, device_imei, device_id, provider, device_type, recorded_at,
          temperature_c, probe_temperature_c, humidity_pct, light_lux,
          accel_x, accel_y, accel_z, accel_magnitude, box_open, shipment_id, quality_flags, px_payload
        ) values (
          ${eventId}, ${s.device_imei}, ${s.device_id}, ${s.provider}, ${s.type}, ${readingAt},
          ${s.temperature}, ${meta.probe_temperature}, ${s.humidity}, ${s.light_level},
          ${s.accelerometer?.x ?? null}, ${s.accelerometer?.y ?? null}, ${s.accelerometer?.z ?? null},
          ${s.accelerometer?.magnitude ?? null}, ${s.box_open}, ${shipmentId},
          ${flagsFor(issues, "sensor")}::text[], ${tx.json(s as never)}
        )
        on conflict on constraint sensor_readings_device_time_key do nothing
        returning id
      `;
      sensorStored = rows.length > 0;
      if (!sensorStored) {
        issues.push({
          code: "READING_ALREADY_EXISTS",
          severity: "warning",
          scope: "sensor",
          field: "EntryTimeEpoch",
          message: "A sensor reading for this device and timestamp already exists; the first one received is kept",
        });
      }
    }

    if (location) {
      const l = location;
      const rows = await tx`
        insert into location_readings (
          event_id, device_imei, device_id, provider, device_type, recorded_at,
          latitude, longitude, altitude_m, location_accuracy_m, location_accuracy_category, location_source,
          street, locality, state, country, postal_code, full_address,
          battery_level, cellular_dbm, wifi_access_points, shipment_id, quality_flags, px_payload
        ) values (
          ${eventId}, ${l.device_imei}, ${l.device_id}, ${l.provider}, ${l.type}, ${readingAt},
          ${l.latitude}, ${l.longitude}, ${l.altitude}, ${l.location_accuracy}, ${l.location_accuracy_category},
          ${l.location_source}, ${l.address?.street ?? null}, ${l.address?.locality ?? null},
          ${l.address?.state ?? null}, ${l.address?.country ?? null}, ${l.address?.postal_code ?? null},
          ${l.address?.full_address ?? null}, ${l.battery_level}, ${l.cellular_dbm}, ${l.wifi_access_points},
          ${shipmentId}, ${flagsFor(issues, "location")}::text[], ${tx.json(l as never)}
        )
        on conflict on constraint location_readings_device_time_key do nothing
        returning id
      `;
      locationStored = rows.length > 0;
      if (!locationStored) {
        issues.push({
          code: "READING_ALREADY_EXISTS",
          severity: "warning",
          scope: "location",
          field: "EntryTimeEpoch",
          message: "A location reading for this device and timestamp already exists; the first one received is kept",
        });
      }
    }

    const status: IngestStatus = !sensorStored && !locationStored ? "duplicate" : result.status;

    await tx`
      update ingest_events
      set status = ${status}, issues = ${tx.json(issues as never)}, processing_ms = ${Date.now() - started}
      where id = ${eventId}
    `;

    return {
      request_id: ctx.requestId,
      event_id: eventId,
      status,
      sensor: { stored: sensorStored, data: result.sensor },
      location: { stored: locationStored, data: location },
      issues,
    } satisfies IngestResponse;
  }) as Promise<IngestResponse>;
}

/** Bodies that are not valid JSON are still logged, so partner integration bugs are diagnosable. */
export async function recordUnparseableBody(sql: Sql, body: string, ctx: IngestContext, message: string): Promise<string> {
  const id = randomUUID();
  const issues: Issue[] = [{ code: "INVALID_PAYLOAD", severity: "error", scope: "payload", field: "$", message }];
  await sql`
    insert into ingest_events (id, request_id, api_client_id, provider, raw_body, status, issues)
    values (${id}, ${ctx.requestId}, ${ctx.apiClientId}, ${PROVIDER}, ${body.slice(0, 65_536)}, 'rejected', ${sql.json(issues as never)})
  `;
  return id;
}
