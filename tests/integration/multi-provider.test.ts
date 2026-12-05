import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { ingestPayload } from "@/lib/ingest";
import { elproAdapter } from "@/lib/providers/elpro";
import { tiveAdapter } from "@/lib/providers/tive";
import { reprocessEvents } from "@/lib/reprocess";
import { elproUpload } from "../fixtures/elpro";
import samples from "../fixtures/sample-tive-payloads.json";
import { connect, resetDatabase } from "./db";

const sql = connect();
const NOW = Date.UTC(2026, 0, 1);
let n = 0;
const ctx = () => ({ requestId: `mp-${++n}`, apiClientId: null, now: NOW });
const sample = (name: string) => structuredClone(samples.payloads.find((p) => p.name === name)!.payload) as Record<string, unknown>;
const count = async (table: string) => (await sql`select count(*)::int as n from ${sql(table)}`)[0].n as number;

beforeEach(async () => {
  await resetDatabase(sql);
});
afterAll(async () => {
  await sql.end();
});

describe("passive logger uploads (Elpro adapter)", () => {
  it("stores one sensor reading per row and the upload fix", async () => {
    const r = await ingestPayload(sql, elproAdapter, elproUpload(), ctx());
    expect(r.status).toBe("accepted");
    expect(r.readings).toHaveLength(5);
    expect(await count("sensor_readings")).toBe(5);
    expect(await count("location_readings")).toBe(1);
    const [device] = await sql`select * from devices where provider = 'Elpro'`;
    expect(device).toMatchObject({ device_imei: "EP4F2A91C7", device_name: "Pallet-7" });
    const [event] = await sql`select transform_version, reading_at from ingest_events`;
    expect(event.transform_version).toBe("elpro@1");
  });

  it("dedupes overlapping uploads row by row (loggers re-send their whole memory)", async () => {
    await ingestPayload(sql, elproAdapter, elproUpload(), ctx());
    // Next upload: the same 5 rows plus 3 new ones, uploaded later from elsewhere.
    const base = elproUpload().series as { values: number[][] };
    const second = elproUpload({
      uploadedAt: "2025-02-10T10:00:00+01:00",
      uploadLocation: { lat: 50.0379, lon: 8.5622, accuracyM: 20, source: "gateway" },
      series: { start: "2025-02-10T08:00:00+01:00", intervalSeconds: 900, values: [...base.values, [41.2, 44, 5], [41.1, 44, 5], [41.0, 44, 5], [40.9, 44, 5]] },
    });
    const r = await ingestPayload(sql, elproAdapter, second, ctx());
    expect(r.status).toBe("accepted");
    expect(r.readings.map((x) => x.sensor.outcome)).toEqual(["conflict", "conflict", "conflict", "conflict", "conflict", "inserted", "inserted", "inserted", "inserted"]);
    expect(await count("sensor_readings")).toBe(9);
    expect(await count("location_readings")).toBe(2);
  });

  it("keeps the same hardware id from different providers apart", async () => {
    const tive = sample("Minimal Data Payload");
    await ingestPayload(sql, tiveAdapter, tive, ctx());
    await ingestPayload(sql, elproAdapter, elproUpload({ loggerSerial: "866088073468442" }), ctx());
    const rows = await sql`select provider from devices where device_imei = '866088073468442' order by provider`;
    expect(rows.map((r) => r.provider)).toEqual(["Elpro", "Tive"]);
  });

  it("scopes exact-replay detection to the provider", async () => {
    const upload = elproUpload();
    expect((await ingestPayload(sql, elproAdapter, upload, ctx())).status).toBe("accepted");
    expect((await ingestPayload(sql, elproAdapter, upload, ctx())).status).toBe("duplicate");
  });
});

describe("reprocessing", () => {
  async function ingestAllSamples() {
    for (const s of samples.payloads) await ingestPayload(sql, tiveAdapter, s.payload, ctx());
    await ingestPayload(sql, elproAdapter, elproUpload(), ctx());
  }

  it("is a no-op when nothing changed", async () => {
    await ingestAllSamples();
    const summary = await reprocessEvents(sql);
    expect(summary.events).toBe(14);
    expect(summary.status_changes).toEqual({});
    expect(summary.sensor.updated ?? 0).toBe(0);
    expect(summary.location.updated ?? 0).toBe(0);
    expect(summary.sensor.inserted ?? 0).toBe(0);
    expect(summary.orphaned_readings).toBe(0);
  });

  it("regenerates rows written by an older transform version (--stale)", async () => {
    await ingestAllSamples();
    // Simulate rows produced by a previous, buggy mapping.
    await sql`
      update sensor_readings
      set px_payload = jsonb_set(px_payload, '{temperature}', '999'), temperature_c = 999, transform_version = 'tive@0'
      where device_imei = '866088073468440'`;
    await sql`update ingest_events set transform_version = 'tive@0' where device_imei = '866088073468440'`;

    const summary = await reprocessEvents(sql, { provider: "Tive", staleOnly: true });
    expect(summary.events).toBe(3); // the three B234567 events
    expect(summary.sensor.updated).toBe(3);

    const rows = await sql`select temperature_c, transform_version, px_payload from sensor_readings where device_imei = '866088073468440' order by recorded_at`;
    expect(rows.map((r) => Number(r.temperature_c))).toEqual([4.5, 4.63, 4.75]);
    expect(rows.every((r) => r.transform_version === "tive@1" && r.px_payload.temperature !== 999)).toBe(true);
    // Nothing else was touched.
    expect((await reprocessEvents(sql, { staleOnly: true })).events).toBe(0);
  });

  it("recovers a payload that was rejected before its device was known", async () => {
    const nameOnly = sample("Device Name Only");
    nameOnly.EntryTimeEpoch = 1739300000000;
    const first = await ingestPayload(sql, tiveAdapter, nameOnly, ctx());
    expect(first.status).toBe("rejected");
    await ingestPayload(sql, tiveAdapter, sample("Standard Temperature Shipment"), ctx()); // registers A571992

    const summary = await reprocessEvents(sql, { eventIds: [first.event_id] });
    expect(summary.status_changes).toEqual({ "rejected->accepted": 1 });
    expect(summary.sensor.inserted).toBe(1);
    const [event] = await sql`select status, device_imei, reprocessed_at from ingest_events where id = ${first.event_id}`;
    expect(event).toMatchObject({ status: "accepted", device_imei: "863257063350583" });
    expect(event.reprocessed_at).not.toBeNull();
  });

  it("never lets a reprocessed event overwrite a reading another event owns", async () => {
    await ingestAllSamples();
    const before = await sql`select event_id, px_payload from sensor_readings where device_imei = '863257063350583' order by recorded_at`;
    await reprocessEvents(sql, { provider: "Tive" });
    const after = await sql`select event_id, px_payload from sensor_readings where device_imei = '863257063350583' order by recorded_at`;
    expect(after).toEqual(before);
  });

  it("reports readings a new mapping no longer produces, without deleting them", async () => {
    const r = await ingestPayload(sql, tiveAdapter, sample("GPS Location Shipment"), ctx());
    // Pretend the raw payload had a bad fix all along (e.g. the new mapping rejects it).
    await sql`update ingest_events set raw_payload = jsonb_set(raw_payload, '{Location,Latitude}', '95') where id = ${r.event_id}`;
    const summary = await reprocessEvents(sql, { eventIds: [r.event_id] });
    expect(summary.orphaned_readings).toBe(1);
    expect(summary.status_changes).toEqual({ "accepted->partial": 1 });
    expect(await count("location_readings")).toBe(1);
  });

  it("dry run reports the same summary but changes nothing", async () => {
    const nameOnly = sample("Device Name Only");
    nameOnly.EntryTimeEpoch = 1739300000000;
    const first = await ingestPayload(sql, tiveAdapter, nameOnly, ctx());
    await ingestPayload(sql, tiveAdapter, sample("Standard Temperature Shipment"), ctx());

    const dry = await reprocessEvents(sql, { dryRun: true });
    expect(dry).toMatchObject({ dry_run: true, status_changes: { "rejected->accepted": 1 } });
    const [event] = await sql`select status from ingest_events where id = ${first.event_id}`;
    expect(event.status).toBe("rejected");
    expect(await count("sensor_readings")).toBe(1);
  });
});
