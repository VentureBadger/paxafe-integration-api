import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { hashApiKey } from "@/lib/auth";
import samples from "../fixtures/sample-tive-payloads.json";
import { connect, resetDatabase, TEST_DATABASE_URL } from "./db";

process.env.DATABASE_URL = TEST_DATABASE_URL;
const { POST: webhook } = await import("@/app/api/webhook/[provider]/route");
const { GET: getEvents } = await import("@/app/api/events/route");
const { GET: getEvent } = await import("@/app/api/events/[id]/route");
const { GET: getReadings } = await import("@/app/api/readings/route");
const { GET: health } = await import("@/app/api/health/route");
const { getSql } = await import("@/lib/db/client");

const sql = connect();
const KEY = "pxf_test_key_0123456789";
const BASE = "http://localhost/api";
const sample = (name: string) => samples.payloads.find((p) => p.name === name)!.payload;

const params = (provider: string) => ({ params: Promise.resolve({ provider }) });

function post(body: unknown, headers: Record<string, string> = {}, provider = "tive") {
  return webhook(
    new Request(`${BASE}/webhook/${provider}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": KEY, ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    params(provider),
  );
}
const get = (path: string, key = KEY) => new Request(`${BASE}${path}`, { headers: { "x-api-key": key } });

beforeAll(async () => {
  await resetDatabase(sql);
});
beforeEach(async () => {
  await sql`truncate ingest_events, sensor_readings, location_readings, devices, shipments, api_clients cascade`;
  await sql`insert into api_clients (name, key_prefix, key_hash, allowed_providers) values ('test', ${KEY.slice(0, 8)}, ${hashApiKey(KEY)}, '{Tive}')`;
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
      provider: "Tive",
      readings: [
        {
          timestamp: 1739215646000,
          sensor: { stored: true, outcome: "inserted", data: { device_id: "A571992", temperature: 10.08 } },
          location: { stored: true, outcome: "inserted", data: { location_source: "WiFi", location_accuracy_category: "High" } },
        },
      ],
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
    const res = await webhook(
      new Request(`${BASE}/webhook/tive`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(sample("GPS Location Shipment")),
      }),
      params("tive"),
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
    expect(body.summary).toEqual({ accepted: 9, conflict: 3, rejected: 1 });
    expect(body.results.map((r: { status: string }) => r.status)).toHaveLength(13);
  });

  it("400s JSON that is nested too deep or contains U+0000, instead of failing with 503", async () => {
    const deep = "[".repeat(5000) + "]".repeat(5000);
    expect((await post(deep)).status).toBe(400);
    const withNul = JSON.stringify({ ...sample("Minimal Data Payload"), Note: "a\u0000b" });
    expect((await post(withNul)).status).toBe(400);
  });

  it("401s an unknown provider without a key, so the provider list is not public", async () => {
    expect((await post(sample("Minimal Data Payload"), { "x-api-key": "nope" }, "acme")).status).toBe(401);
  });

  it("400s an empty or oversized batch", async () => {
    expect((await post([])).status).toBe(400);
    expect((await post(Array(101).fill(sample("Minimal Data Payload")))).status).toBe(400);
  });
});

describe("provider routing", () => {
  it("404s an unknown provider and lists the known ones", async () => {
    const res = await post(sample("GPS Location Shipment"), {}, "acme");
    expect(res.status).toBe(404);
    expect((await res.json()).providers).toEqual(["tive", "elpro"]);
  });

  it("403s when the key is not scoped to the provider", async () => {
    const res = await post({ loggerSerial: "EP12345678" }, {}, "elpro");
    expect(res.status).toBe(403);
    const [{ count }] = await sql`select count(*)::int from ingest_events`;
    expect(count).toBe(0);
  });

  it("accepts the provider once the key is scoped to it", async () => {
    await sql`update api_clients set allowed_providers = '{Tive,Elpro}'`;
    const upload = {
      loggerSerial: "EP12345678",
      channels: [{ id: 1, measurand: "temperature", unit: "°C" }],
      series: { start: "2025-02-10T08:00:00+01:00", intervalSeconds: 900, values: [[5.1], [5.3]] },
    };
    const res = await post(upload, {}, "elpro");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ provider: "Elpro", status: "accepted" });
    expect(body.readings).toHaveLength(2);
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
    expect(detail.sensor).toHaveLength(1);
    expect(detail.sensor[0]).toMatchObject({ device_id: "A571992", _probe_temperature: 9.94, _transform_version: "tive@2" });
    expect(detail.sensor[0]._extras).toMatchObject({ cellular_signal_strength: "Poor", battery_estimation: "N/A" });
    expect(detail.location[0].address.locality).toBe("Bronx");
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

  it("requires a device or shipment filter on readings", async () => {
    expect((await getReadings(get("/readings?provider=Tive"))).status).toBe(400);
  });

  it("only shows data from providers the key is scoped to", async () => {
    await sql`update api_clients set allowed_providers = '{Tive,Elpro}'`;
    const upload = {
      loggerSerial: "EP12345678",
      channels: [{ id: 1, measurand: "temperature", unit: "°C" }],
      series: { start: "2025-02-10T08:00:00+01:00", intervalSeconds: 900, values: [[5.1]] },
    };
    const { event_id } = await (await post(upload, {}, "elpro")).json();
    await sql`update api_clients set allowed_providers = '{Tive}'`;

    expect((await (await getEvents(get("/events"))).json()).events).toHaveLength(0);
    expect((await getEvent(get(`/events/${event_id}`), { params: Promise.resolve({ id: event_id }) })).status).toBe(404);
    expect((await (await getReadings(get("/readings?device_imei=EP12345678"))).json()).sensor).toHaveLength(0);
  });

  it("pages through events with an exact cursor", async () => {
    for (const s of samples.payloads.slice(0, 5)) await post(s.payload);
    const seen: string[] = [];
    let cursor: string | null = "";
    while (cursor !== null) {
      const page: { events: { id: string }[]; next_cursor: string | null } = await (
        await getEvents(get(`/events?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`))
      ).json();
      seen.push(...page.events.map((e) => e.id));
      cursor = page.next_cursor;
    }
    expect(new Set(seen).size).toBe(5);
    expect((await getEvents(get("/events?cursor=yesterday"))).status).toBe(400);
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
    expect(await res.json()).toMatchObject({ status: "ok", database: "ok", schema: expect.stringMatching(/^\d{14}_/) });
  });
});

describe("request logging", () => {
  const linesDuring = async (work: () => Promise<unknown>) => {
    const spies = (["log", "warn", "error"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    try {
      await work();
      return spies.flatMap((s) => s.mock.calls.map((c) => JSON.parse(String(c[0]))));
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
  };

  it("writes exactly one access line per webhook, carrying the ingest result", async () => {
    const lines = await linesDuring(() => post(sample("Standard Temperature Shipment"), { "x-request-id": "log-test-1" }));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: "info", msg: "webhook", request_id: "log-test-1", method: "POST", path: "/api/webhook/tive",
      status: 200, client: "test", provider: "Tive", ingest_status: "accepted", readings: 1,
    });
    expect(lines[0].ms).toEqual(expect.any(Number));
  });

  it("logs rejected keys as warnings and never logs the key", async () => {
    const lines = await linesDuring(() => post({}, { "x-api-key": "pxf_wrong_key_that_should_not_appear" }));
    expect(lines).toEqual([expect.objectContaining({ level: "warn", status: 401, client: null })]);
    expect(JSON.stringify(lines)).not.toContain("pxf_wrong_key");
  });
});
