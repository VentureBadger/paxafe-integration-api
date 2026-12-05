import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { ingestPayload, payloadHash } from "@/lib/ingest";
import { tiveAdapter } from "@/lib/providers/tive";
import samples from "../fixtures/sample-tive-payloads.json";
import { connect, resetDatabase } from "./db";

const sql = connect();
const ingest = (raw: unknown, c: ReturnType<typeof ctx>) => ingestPayload(sql, tiveAdapter, raw, c);
const NOW = Date.UTC(2026, 0, 1);
let n = 0;
const ctx = () => ({ requestId: `test-${++n}`, apiClientId: null, now: NOW });
const sample = (name: string) => structuredClone(samples.payloads.find((p) => p.name === name)!.payload) as Record<string, unknown>;
const codes = (issues: { code: string }[]) => issues.map((i) => i.code);

beforeEach(async () => {
  await resetDatabase(sql);
});
afterAll(async () => {
  await sql.end();
});

describe("replaying every sample in file order", () => {
  it("produces the expected outcome for each delivery", async () => {
    const outcomes: Record<string, { status: string; codes: string[] }> = {};
    for (const s of samples.payloads) {
      const r = await ingest(s.payload, ctx());
      outcomes[s.name] = { status: r.status, codes: codes(r.issues) };
    }

    expect(outcomes).toEqual({
      "Standard Temperature Shipment": { status: "accepted", codes: ["SHIPMENT_DEVICE_MISMATCH"] },
      "Device A571992 Reading": { status: "conflict", codes: ["INVALID_COORDINATES", "READING_ALREADY_EXISTS"] },
      "GPS Location Shipment": { status: "accepted", codes: [] },
      "Vaccine Shipment Checkpoint": { status: "accepted", codes: ["SENSOR_SENTINEL_VALUE", "IMPLAUSIBLE_MOVEMENT"] },
      "Device Name Only": {
        status: "conflict",
        codes: ["DEVICE_IMEI_RESOLVED", "READING_ALREADY_EXISTS", "READING_ALREADY_EXISTS"],
      },
      "Biologics Replenishment Shipment": { status: "accepted", codes: ["TIMESTAMP_UNIT_NORMALIZED"] },
      "Cellular Location Only": { status: "accepted", codes: ["SENSOR_SENTINEL_VALUE"] },
      "Standard Temperature Shipment Update": {
        status: "accepted",
        codes: ["NUMERIC_STRING_COERCED", "NUMERIC_STRING_COERCED", "NUMERIC_STRING_COERCED", "SHIPMENT_DEVICE_MISMATCH"],
      },
      "Device A571992 Follow-up Reading": { status: "conflict", codes: ["INVALID_COORDINATES", "READING_ALREADY_EXISTS"] },
      "Clinical Supply Shipment": { status: "accepted", codes: [] },
      "Minimal Data Payload": { status: "accepted", codes: [] },
      "Vaccine Shipment Southbound": { status: "accepted", codes: ["TIMESTAMP_MISMATCH"] },
      "Entity and Device Name": { status: "rejected", codes: ["MISSING_DEVICE_IMEI"] },
    });

    const [{ sensors }] = await sql`select count(*)::int as sensors from sensor_readings`;
    const [{ locations }] = await sql`select count(*)::int as locations from location_readings`;
    const [{ events }] = await sql`select count(*)::int as events from ingest_events`;
    const [{ devices }] = await sql`select count(*)::int as devices from devices`;
    expect({ sensors, locations, events, devices }).toEqual({ sensors: 9, locations: 9, events: 13, devices: 6 });
    const [rejected] = await sql`select raw_payload, issues from ingest_events where status = 'rejected'`;
    expect(rejected.raw_payload.DeviceName).toBe("Ship33CABOL");
    const [flagged] = await sql`
      select quality_flags, px_payload from location_readings where 'IMPLAUSIBLE_MOVEMENT' = any (quality_flags)`;
    expect(flagged.px_payload.address.locality).toBe("Richmond");

    const [probe] = await sql`
      select probe_temperature_c, temperature_c from sensor_readings
      where device_imei = '863257063350583' order by recorded_at limit 1`;
    expect({ probe: Number(probe.probe_temperature_c), temp: Number(probe.temperature_c) }).toEqual({ probe: 9.94, temp: 10.08 });

    const [ship] = await sql`select * from shipments where shipment_id = 'INV-45678/VACCINE-BATCH'`;
    expect(ship).toMatchObject({ carrier: expect.any(String), description: "COVID Vaccine Shipment" });
  });
});

describe("idempotency", () => {
  it("short-circuits an exact replay and links it to the original event", async () => {
    const payload = sample("GPS Location Shipment");
    const first = await ingest(payload, ctx());
    const reordered = Object.fromEntries(Object.entries(payload).reverse());
    const replay = await ingest(reordered, ctx());
    expect(payloadHash(reordered)).toBe(payloadHash(payload));
    expect(replay).toMatchObject({ status: "duplicate", duplicate_of: first.event_id });
    const [{ count }] = await sql`select count(*)::int from sensor_readings`;
    expect(count).toBe(1);
  });

  it("serializes concurrent identical deliveries", async () => {
    const payload = sample("Clinical Supply Shipment");
    const results = await Promise.all(Array.from({ length: 5 }, () => ingest(payload, ctx())));
    expect(results.filter((r) => r.status === "accepted")).toHaveLength(1);
    expect(results.filter((r) => r.status === "duplicate")).toHaveLength(4);
  });

  it("re-processes a previously rejected payload (it may be resolvable now)", async () => {
    const nameOnly = sample("Device Name Only");
    nameOnly.EntryTimeEpoch = 1739300000000;
    expect((await ingest(nameOnly, ctx())).status).toBe("rejected");

    await ingest(sample("Standard Temperature Shipment"), ctx());
    const retry = await ingest(nameOnly, ctx());
    expect(retry.status).toBe("accepted");
    expect(retry.readings[0].sensor.data?.device_imei).toBe("863257063350583");
  });
});

describe("device registry", () => {
  it("refuses to resolve a DeviceName shared by two IMEIs", async () => {
    const a = sample("Minimal Data Payload");
    const b = { ...sample("Minimal Data Payload"), DeviceId: "866088073468999", EntryTimeEpoch: 1739474847000 };
    await ingest(a, ctx());
    await ingest(b, ctx());
    const nameOnly = { DeviceName: "D456789", EntryTimeEpoch: 1739474900000, Temperature: { Celsius: 3 }, Location: { Latitude: 1, Longitude: 1 } };
    const r = await ingest(nameOnly, ctx());
    expect(r.status).toBe("rejected");
  });

  it("only lets a newer reading rename a device", async () => {
    const newer = { ...sample("Minimal Data Payload"), DeviceName: "RENAMED", EntryTimeEpoch: 1739474900000 };
    const older = { ...sample("Minimal Data Payload"), DeviceName: "STALE", EntryTimeEpoch: 1739474000000 };
    await ingest(newer, ctx());
    await ingest(older, ctx());
    const [device] = await sql`select device_name from devices where device_imei = '866088073468442'`;
    expect(device.device_name).toBe("RENAMED");
  });
});

describe("transactional safety", () => {
  it("rolls back everything if a statement fails mid-ingest", async () => {
    await sql.unsafe(`
      create function fail() returns trigger language plpgsql as $$ begin raise exception 'boom'; end $$;
      create trigger fail before insert on location_readings for each statement execute function fail();
    `);
    await expect(ingest(sample("GPS Location Shipment"), ctx())).rejects.toThrow("boom");
    const [{ events }] = await sql`select count(*)::int as events from ingest_events`;
    const [{ sensors }] = await sql`select count(*)::int as sensors from sensor_readings`;
    expect({ events, sensors }).toEqual({ events: 0, sensors: 0 });
  });

  it("records a payload the database refuses as rejected, so the sender does not retry it forever", async () => {
    await sql`alter table location_readings add constraint test_fail check (latitude < 0)`;
    const r = await ingest(sample("GPS Location Shipment"), ctx());
    expect(r).toMatchObject({ status: "rejected", issues: [{ code: "UNSTORABLE_VALUE" }] });
    const [event] = await sql`select status, raw_payload from ingest_events`;
    expect(event.status).toBe("rejected");
    expect(event.raw_payload).not.toBeNull();
    expect(await sql`select 1 from sensor_readings`).toHaveLength(0);
  });
});
