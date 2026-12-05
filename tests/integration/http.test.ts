import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hashApiKey } from "@/lib/auth";
import samples from "../fixtures/sample-tive-payloads.json";
import { connect, resetDatabase, TEST_DATABASE_URL } from "./db";

process.env.DATABASE_URL = TEST_DATABASE_URL;
const { POST } = await import("@/app/api/webhook/tive/route");
const { GET: getEvents } = await import("@/app/api/events/route");
const { GET: getEvent } = await import("@/app/api/events/[id]/route");
const { GET: getReadings } = await import("@/app/api/readings/route");
const { GET: health } = await import("@/app/api/health/route");
const { getSql } = await import("@/lib/db/client");

const sql = connect();
const KEY = "pxf_test_key_0123456789";
const BASE = "http://localhost/api";
const sample = (name: string) => samples.payloads.find((p) => p.name === name)!.payload;

function post(body: unknown, headers: Record<string, string> = {}) {
  return POST(
    new Request(`${BASE}/webhook/tive`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": KEY, ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}
const get = (path: string, key = KEY) => new Request(`${BASE}${path}`, { headers: { "x-api-key": key } });

beforeAll(async () => {
  await resetDatabase(sql);
});
beforeEach(async () => {
  await sql`truncate ingest_events, sensor_readings, location_readings, devices, shipments, api_clients cascade`;
  await sql`insert into api_clients (name, key_prefix, key_hash) values ('test', ${KEY.slice(0, 8)}, ${hashApiKey(KEY)})`;
});
afterAll(async () => {
  await sql.end();
  await getSql().end();
});

describe("POST /api/webhook/tive", () => {
  it("accepts a valid payload and returns the PAXAFE records", async () => {
    const res = await post(sample("Standard Temperature Shipment"));
    expect(res.status).toBe(200);
    expect(res.headers.get("x-request-id")).toBeTruthy();
    const body = await res.json();
    expect(body).toMatchObject({
      status: "accepted",
      sensor: { stored: true, data: { device_id: "A571992", temperature: 10.08 } },
      location: { stored: true, data: { location_source: "WiFi", location_accuracy_category: "High" } },
    });
  });

  it("propagates a caller-supplied X-Request-Id", async () => {
    const res = await post(sample("GPS Location Shipment"), { "x-request-id": "tive-delivery-42" });
    expect(res.headers.get("x-request-id")).toBe("tive-delivery-42");
  });

  it("accepts Authorization: Bearer as an alternative", async () => {
    const res = await post(sample("GPS Location Shipment"), { "x-api-key": "", authorization: `Bearer ${KEY}` });
    expect(res.status).toBe(200);
  });

  it.each([
    ["missing", {}],
    ["wrong", { "x-api-key": "pxf_nope" }],
  ])("401s on a %s API key", async (_label, headers) => {
    const res = await POST(
      new Request(`${BASE}/webhook/tive`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(sample("GPS Location Shipment")),
      }),
    );
    expect(res.status).toBe(401);
    const [{ count }] = await sql`select count(*)::int from ingest_events`;
    expect(count).toBe(0);
  });

  it("401s for a revoked key", async () => {
    await sql`update api_clients set revoked_at = now()`;
    expect((await post(sample("GPS Location Shipment"))).status).toBe(401);
  });

  it("422s an unusable payload and still records it", async () => {
    const res = await post(sample("Entity and Device Name"));
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.status).toBe("rejected");
    const [event] = await sql`select status, raw_payload from ingest_events where id = ${body.event_id}`;
    expect(event).toMatchObject({ status: "rejected", raw_payload: { DeviceName: "Ship33CABOL" } });
  });

  it("400s invalid JSON and records the raw body", async () => {
    const res = await post('{"DeviceId": "8632', {});
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("invalid_json");
    const [event] = await sql`select raw_body, status from ingest_events where id = ${body.event_id}`;
    expect(event).toEqual({ raw_body: '{"DeviceId": "8632', status: "rejected" });
  });

  it("415s a non-JSON content type", async () => {
    expect((await post("a=b", { "content-type": "application/x-www-form-urlencoded" })).status).toBe(415);
  });

  it("413s an oversized body", async () => {
    expect((await post({ ...sample("GPS Location Shipment"), Padding: "x".repeat(300_000) })).status).toBe(413);
  });

  it("processes a batch with independent per-item results (207)", async () => {
    const batch = samples.payloads.map((p) => p.payload);
    const res = await post(batch);
    expect(res.status).toBe(207);
    const body = await res.json();
    expect(body.count).toBe(13);
    expect(body.summary).toEqual({ accepted: 9, duplicate: 3, rejected: 1 });
    expect(body.results.map((r: { status: string }) => r.status)).toHaveLength(13);
  });

  it("400s an empty or oversized batch", async () => {
    expect((await post([])).status).toBe(400);
    expect((await post(Array(101).fill(sample("Minimal Data Payload")))).status).toBe(400);
  });
});

describe("read endpoints", () => {
  it("lists events, filters by status, and returns one event with its records", async () => {
    await post(sample("Standard Temperature Shipment"));
    await post(sample("Entity and Device Name"));

    const all = await (await getEvents(get("/events"))).json();
    expect(all.events).toHaveLength(2);

    const rejected = await (await getEvents(get("/events?status=rejected"))).json();
    expect(rejected.events).toHaveLength(1);

    const accepted = all.events.find((e: { status: string }) => e.status === "accepted");
    const detail = await (await getEvent(get(`/events/${accepted.id}`), { params: Promise.resolve({ id: accepted.id }) })).json();
    expect(detail.sensor).toMatchObject({ device_id: "A571992", _probe_temperature: 9.94 });
    expect(detail.location.address.locality).toBe("Bronx");
    expect(detail.event.raw_payload.DeviceName).toBe("A571992");
  });

  it("validates query parameters", async () => {
    expect((await getEvents(get("/events?status=bogus"))).status).toBe(400);
    expect((await getEvent(get("/events/nope"), { params: Promise.resolve({ id: "nope" }) })).status).toBe(400);
    expect((await getReadings(get("/readings?from=tomorrow"))).status).toBe(400);
  });

  it("requires auth on reads", async () => {
    expect((await getEvents(get("/events", "bad"))).status).toBe(401);
  });

  it("returns stored readings by device and time window", async () => {
    for (const name of ["GPS Location Shipment", "Vaccine Shipment Checkpoint", "Vaccine Shipment Southbound"]) {
      await post(sample(name));
    }
    const all = await (await getReadings(get("/readings?device_imei=866088073468440"))).json();
    expect(all.sensor.map((s: { timestamp: number }) => s.timestamp)).toEqual([1739647646000, 1739305646000, 1739302046000]);
    const windowed = await (await getReadings(get("/readings?device_id=B234567&from=1739305646000&to=2025-02-12T00:00:00Z"))).json();
    expect(windowed.location).toHaveLength(1);
    expect(windowed.location[0]._quality_flags).toContain("IMPLAUSIBLE_MOVEMENT");
  });
});

describe("GET /api/health", () => {
  it("reports database connectivity", async () => {
    const res = await health();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "ok", database: "ok" });
  });
});
