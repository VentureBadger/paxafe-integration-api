import { describe, expect, it } from "vitest";
import { transformElpro } from "@/lib/providers/elpro";
import { contractErrors } from "@/lib/transform/contract";
import { elproUpload, ELPRO_START_MS } from "../fixtures/elpro";

const NOW = Date.UTC(2026, 0, 1);
const run = (overrides: Record<string, unknown> = {}) => transformElpro(elproUpload(overrides), { now: NOW, resolvedHardwareId: null });
const codes = (r: ReturnType<typeof run>) => r.issues.map((i) => i.code);
const series = (values: unknown[][], extra: Record<string, unknown> = {}) => ({
  series: { start: "2025-02-10T08:00:00+01:00", intervalSeconds: 900, values, ...extra },
});

describe("Elpro (illustrative) adapter", () => {
  const r = run();

  it("expands one upload into a reading per row, honouring the UTC offset", () => {
    expect(r.status).toBe("accepted");
    expect(r.readings.map((x) => x.timestamp)).toEqual([0, 1, 2, 3, 4].map((i) => ELPRO_START_MS + i * 900_000));
  });

  it("maps identity: serial -> device_imei, name -> device_id, type Passive", () => {
    expect(r.device).toMatchObject({ hardware_id: "EP4F2A91C7", device_id: "Pallet-7" });
    expect(r.readings[0].sensor).toMatchObject({ device_imei: "EP4F2A91C7", device_id: "Pallet-7", provider: "Elpro", type: "Passive" });
  });

  it("converts Fahrenheit channels and rounds per the PAXAFE rules", () => {
    expect(r.readings.map((x) => x.sensor?.temperature)).toEqual([5, 5.25, 6, 5.5, 5.2]);
    expect(r.readings[0].sensor?.humidity).toBe(45.2);
    expect(r.readings[2].sensor?.humidity).toBeNull();
    expect(r.readings.map((x) => x.probe_temperature)).toEqual([4.9, 5, 5.6, 5.2, 5.1]);
  });

  it("attaches the upload fix to the reading at the same instant", () => {
    expect(r.readings[4].location).toMatchObject({
      latitude: 50.1109,
      longitude: 8.6821,
      location_source: "Gateway",
      location_accuracy: 35,
      location_accuracy_category: "High",
      battery_level: 87,
      timestamp: ELPRO_START_MS + 4 * 900_000,
    });
    expect(r.readings.slice(0, 4).every((x) => x.location === null)).toBe(true);
  });

  it("emits a location-only reading when the upload time matches no row", () => {
    const off = run({ uploadedAt: "2025-02-10T09:07:00+01:00" });
    expect(off.readings).toHaveLength(6);
    expect(off.readings[5]).toMatchObject({ sensor: null, extras: { kind: "upload_fix" } });
  });

  it("produces records that satisfy the PAXAFE schemas", () => {
    for (const x of r.readings) {
      if (x.sensor) expect(contractErrors("sensor", x.sensor)).toEqual([]);
      if (x.location) expect(contractErrors("location", x.location)).toEqual([]);
    }
  });

  it("maps the shipment reference", () => {
    expect(r.shipment?.shipment_id).toBe("CL-13686/PHARMA-SHIP/COLD-LOGISTICS");
  });

  it.each([
    [{ loggerSerial: undefined }, "MISSING_DEVICE_IMEI"],
    [{ loggerSerial: "ab" }, "INVALID_DEVICE_IMEI"],
    [series([[41]], { start: "2025-02-10T08:00:00" }), "INVALID_TIMESTAMP"],
    [series([[41]], { start: "2025-02-30T08:00:00Z" }), "INVALID_TIMESTAMP"],
    [series([[41]], { intervalSeconds: 0 }), "INVALID_SERIES"],
    [series([]), "INVALID_SERIES"],
    [series(Array(2001).fill([41, 45, 5])), "INVALID_SERIES"],
    [{ series: undefined }, "INVALID_SERIES"],
    [{ channels: "temperature" }, "INVALID_SERIES"],
  ])("rejects %j with %s", (override, code) => {
    const out = run(override);
    expect(out.status).toBe("rejected");
    expect(out.readings).toEqual([]);
    expect(codes(out)).toContain(code);
  });

  it("drops only the malformed row, tagging the issue with its index", () => {
    const out = run(series([[41, 45, 5], [41, 45], [42, 44, 5.1]]));
    expect(out.status).toBe("partial");
    expect(out.readings.filter((x) => x.sensor)).toHaveLength(2);
    expect(out.issues.find((i) => i.code === "INVALID_SERIES")).toMatchObject({ reading_index: 1, severity: "error" });
  });

  it("treats a sentinel cell as no reading, before unit conversion", () => {
    const out = run(series([[-32768, 45, 5]]));
    expect(out.readings[0].sensor?.temperature).toBeNull();
    expect(out.issues.find((i) => i.code === "SENSOR_SENTINEL_VALUE")).toMatchObject({ reading_index: 0 });
  });

  it("drops rows more than 24h in the future individually", () => {
    const start = new Date(NOW + 23 * 3_600_000).toISOString();
    const out = run({ uploadLocation: null, ...series([[41, 45, 5], [41, 45, 5], [41, 45, 5], [41, 45, 5], [41, 45, 5], [41, 45, 5], [41, 45, 5]], { start, intervalSeconds: 3600 }) });
    expect(out.status).toBe("partial");
    expect(out.readings.map((x) => x.timestamp - NOW)).toEqual([23 * 3_600_000, 24 * 3_600_000]);
  });

  it("ignores unknown channels and units but keeps the rest", () => {
    const out = run({
      channels: [
        { id: 1, measurand: "temperature", unit: "K" },
        { id: 2, measurand: "pressure", unit: "hPa" },
        { id: 3, measurand: "humidity", unit: "furlongs" },
      ],
      ...series([[278.15, 1013, 40]]),
    });
    expect(out.readings[0].sensor).toMatchObject({ temperature: 5, humidity: null });
    expect(codes(out).filter((c) => c === "UNKNOWN_CHANNEL")).toHaveLength(2);
  });

  it("tags each issue with the row it came from, even after earlier rows were dropped", () => {
    const out = run({ uploadLocation: null, ...series([[41, 45], [5], [41, 45, 5], [327.67, 45, 5]]) });
    expect(out.readings.map((x) => x.index)).toEqual([2, 3]);
    expect(out.issues.filter((i) => i.code === "INVALID_SERIES").map((i) => i.reading_index)).toEqual([0, 1]);
    expect(out.issues.find((i) => i.code === "SENSOR_SENTINEL_VALUE")).toMatchObject({ reading_index: 3 });
  });

  it("drops an upload fix whose time is in the future without touching the readings", () => {
    const out = run({ uploadedAt: "2099-01-01T00:00:00Z" });
    expect(out.status).toBe("partial");
    expect(out.readings.every((x) => x.location === null)).toBe(true);
    expect(codes(out)).toContain("TIMESTAMP_IN_FUTURE");
  });

  it("drops an invalid upload fix but keeps every sensor reading", () => {
    const out = run({ uploadLocation: { lat: 95, lon: 8 } });
    expect(out.status).toBe("partial");
    expect(out.readings).toHaveLength(5);
    expect(out.readings.every((x) => x.location === null)).toBe(true);
    expect(codes(out)).toContain("INVALID_COORDINATES");
  });
});
