import { describe, expect, it } from "vitest";
import { deviceNameNeedingImeiLookup, transformTive } from "@/lib/providers/tive";
import { accuracyCategory } from "@/lib/transform/common";

const NOW = Date.UTC(2026, 0, 1);

function base(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    DeviceId: "863257063350583",
    DeviceName: "A571992",
    EntryTimeEpoch: 1739215646000,
    Temperature: { Celsius: 5.5, Fahrenheit: 41.9 },
    Location: { Latitude: 40.81, Longitude: -73.88 },
    ...overrides,
  };
}
const tive = (raw: unknown, resolvedHardwareId: string | null = null) => {
  const r = transformTive(raw, { now: NOW, resolvedHardwareId });
  return { ...r, sensor: r.readings[0]?.sensor ?? null, location: r.readings[0]?.location ?? null };
};
const run = (overrides: Record<string, unknown> = {}) => tive(base(overrides));
const codeList = (r: ReturnType<typeof tive>) => r.issues.map((i) => i.code);

describe("payload-level validation", () => {
  it.each([[null], [[]], ["string"], [42]])("rejects a non-object payload: %j", (raw) => {
    const r = tive(raw);
    expect(r.status).toBe("rejected");
    expect(codeList(r)).toEqual(["INVALID_PAYLOAD"]);
  });

  it("rejects a missing DeviceName", () => {
    const r = run({ DeviceName: undefined });
    expect(r.status).toBe("rejected");
    expect(codeList(r)).toContain("MISSING_DEVICE_NAME");
  });

  it.each([["12345"], ["86325706335058X"], ["8632570633505831"]])("rejects malformed IMEI %s", (id) => {
    expect(codeList(run({ DeviceId: id }))).toContain("INVALID_DEVICE_IMEI");
  });

  it("does not let a resolved IMEI override a malformed DeviceId", () => {
    const r = tive(base({ DeviceId: "123" }), "863257063350583");
    expect(r.status).toBe("rejected");
  });

  it("accepts a numeric IMEI with a warning", () => {
    const r = run({ DeviceId: 863257063350583 });
    expect(r.sensor?.device_imei).toBe("863257063350583");
    expect(codeList(r)).toEqual(["DEVICE_IMEI_COERCED"]);
  });

  it("only asks for an IMEI lookup when DeviceId is absent", () => {
    expect(deviceNameNeedingImeiLookup(base())).toBeNull();
    expect(deviceNameNeedingImeiLookup(base({ DeviceId: undefined }))).toBe("A571992");
    expect(deviceNameNeedingImeiLookup(base({ DeviceId: null }))).toBe("A571992");
    expect(deviceNameNeedingImeiLookup(base({ DeviceId: undefined, DeviceName: undefined }))).toBeNull();
    expect(deviceNameNeedingImeiLookup("nope")).toBeNull();
  });
});

describe("timestamps", () => {
  it("keeps millisecond epochs as-is", () => expect(run().sensor?.timestamp).toBe(1739215646000));

  it("converts seconds and microseconds", () => {
    expect(run({ EntryTimeEpoch: 1739215646 }).sensor?.timestamp).toBe(1739215646000);
    expect(run({ EntryTimeEpoch: 1739215646000123 }).sensor?.timestamp).toBe(1739215646000);
  });

  it("accepts a numeric-string epoch", () => {
    const r = run({ EntryTimeEpoch: "1739215646000" });
    expect(r.sensor?.timestamp).toBe(1739215646000);
    expect(codeList(r)).toContain("NUMERIC_STRING_COERCED");
  });

  it("falls back to EntryTimeUtc when the epoch is missing", () => {
    const r = run({ EntryTimeEpoch: undefined, EntryTimeUtc: "2025-02-10T19:27:26Z" });
    expect(r.sensor?.timestamp).toBe(1739215646000);
    expect(codeList(r)).toEqual(["TIMESTAMP_FROM_UTC_STRING"]);
  });

  it("flags epoch/UTC disagreement, hints at timezone bugs, and keeps the epoch", () => {
    const r = run({ EntryTimeUtc: "2025-02-10T14:27:26Z" });
    expect(r.sensor?.timestamp).toBe(1739215646000);
    expect(r.issues[0]).toMatchObject({ code: "TIMESTAMP_MISMATCH", value: { diff_ms: 5 * 3_600_000 } });
    expect(r.issues[0].message).toContain("exactly 5h");
  });

  it("tolerates sub-second differences between epoch and UTC string", () => {
    expect(codeList(run({ EntryTimeUtc: "2025-02-10T19:27:26.500Z" }))).toEqual([]);
  });

  it.each([
    [{ EntryTimeEpoch: undefined }, "MISSING_TIMESTAMP"],
    [{ EntryTimeEpoch: "yesterday" }, "MISSING_TIMESTAMP"],
    [{ EntryTimeEpoch: -5 }, "INVALID_TIMESTAMP"],
    [{ EntryTimeEpoch: 1739215646000.5 }, "INVALID_TIMESTAMP"],
    [{ EntryTimeEpoch: Date.UTC(2005, 0, 1) }, "TIMESTAMP_TOO_OLD"],
    [{ EntryTimeEpoch: NOW + 2 * 86_400_000 }, "TIMESTAMP_IN_FUTURE"],
  ])("rejects %j with %s", (override, code) => {
    const r = run(override);
    expect(r.status).toBe("rejected");
    expect(codeList(r)).toContain(code);
  });

  it("allows small clock skew into the future", () => {
    expect(run({ EntryTimeEpoch: NOW + 3_600_000 }).status).toBe("accepted");
  });
});

describe("temperature", () => {
  it.each([[-32768], [32767], [327.67], [-327.68]])("treats %d as a no-reading sentinel", (v) => {
    const r = run({ Temperature: { Celsius: v } });
    expect(r.sensor?.temperature).toBeNull();
    expect(codeList(r)).toEqual(["SENSOR_SENTINEL_VALUE"]);
  });

  it("nulls physically implausible values", () => {
    const r = run({ Temperature: { Celsius: 250 } });
    expect(r.sensor?.temperature).toBeNull();
    expect(codeList(r)).toEqual(["VALUE_OUT_OF_RANGE"]);
  });

  it("accepts cryogenic shipments (LN2 dry shipper)", () => {
    expect(run({ Temperature: { Celsius: -190.4 } }).sensor?.temperature).toBe(-190.4);
  });

  it("derives Celsius from Fahrenheit when Celsius is missing", () => {
    const r = run({ Temperature: { Celsius: null, Fahrenheit: 41 } });
    expect(r.sensor?.temperature).toBe(5);
    expect(codeList(r)).toEqual(["TEMPERATURE_DERIVED_FROM_FAHRENHEIT"]);
  });

  it("does not derive from Fahrenheit when Celsius was a sentinel", () => {
    const r = run({ Temperature: { Celsius: -32768, Fahrenheit: 41 } });
    expect(r.sensor?.temperature).toBeNull();
  });

  it("flags Celsius/Fahrenheit disagreement but keeps Celsius", () => {
    const r = run({ Temperature: { Celsius: 5, Fahrenheit: 80 } });
    expect(r.sensor?.temperature).toBe(5);
    expect(codeList(r)).toEqual(["TEMPERATURE_UNIT_MISMATCH"]);
  });

  it("still produces a sensor record when Temperature is missing", () => {
    const r = run({ Temperature: undefined });
    expect(r.sensor?.temperature).toBeNull();
    expect(codeList(r)).toEqual(["MISSING_TEMPERATURE"]);
  });

  it("drops non-numeric garbage with a warning", () => {
    const r = run({ Temperature: { Celsius: "warm" } });
    expect(r.sensor?.temperature).toBeNull();
    expect(codeList(r)).toEqual(["INVALID_TYPE"]);
  });
});

describe("other sensor fields", () => {
  it("rounds humidity / light / accelerometer per the PAXAFE precision rules", () => {
    const r = run({
      Humidity: { Percentage: 55.25 },
      Light: { Lux: 125.55 },
      Accelerometer: { G: 1.0125, X: 0.0625, Y: -0.0005, Z: 0.9995 },
    });
    expect(r.sensor).toMatchObject({
      humidity: 55.3,
      light_level: 125.6,
      accelerometer: { x: 0.063, y: -0.001, z: 1, magnitude: 1.013 },
    });
  });

  it("nulls out-of-range humidity and negative lux", () => {
    const r = run({ Humidity: { Percentage: 140 }, Light: { Lux: -3 } });
    expect(r.sensor).toMatchObject({ humidity: null, light_level: null });
    expect(codeList(r)).toEqual(["VALUE_OUT_OF_RANGE", "VALUE_OUT_OF_RANGE"]);
  });

  it("emits accelerometer: null when every axis is null", () => {
    expect(run({ Accelerometer: { G: null, X: null, Y: null, Z: null } }).sensor?.accelerometer).toBeNull();
  });

  it("reports a wrongly-typed block instead of crashing", () => {
    const r = run({ Humidity: "55%" });
    expect(r.sensor?.humidity).toBeNull();
    expect(codeList(r)).toEqual(["INVALID_TYPE"]);
  });
});

describe("location", () => {
  it.each([
    [{ Latitude: 95, Longitude: 0 }, "INVALID_COORDINATES"],
    [{ Latitude: 40, Longitude: -200 }, "INVALID_COORDINATES"],
    [{ Latitude: 0, Longitude: 0 }, "NULL_ISLAND_COORDINATES"],
    [{ Latitude: null, Longitude: -73 }, "MISSING_LOCATION"],
    [{ Latitude: "north", Longitude: -73 }, "MISSING_LOCATION"],
  ])("drops location %j (%s) but keeps the sensor record", (loc, code) => {
    const r = run({ Location: loc });
    expect(r.status).toBe("partial");
    expect(r.location).toBeNull();
    expect(r.sensor).not.toBeNull();
    expect(codeList(r)).toContain(code);
  });

  it("drops location when the block is missing", () => {
    const r = run({ Location: undefined });
    expect(r.status).toBe("partial");
    expect(codeList(r)).toEqual(["MISSING_LOCATION"]);
  });

  it("accepts boundary coordinates", () => {
    expect(run({ Location: { Latitude: -90, Longitude: 180 } }).location).toMatchObject({ latitude: -90, longitude: 180 });
  });

  it("falls back to Kilometers / Miles for accuracy and rounds to an integer", () => {
    expect(run({ Location: { Latitude: 1, Longitude: 1, Accuracy: { Kilometers: 1.2345 } } }).location?.location_accuracy).toBe(1235);
    expect(run({ Location: { Latitude: 1, Longitude: 1, Accuracy: { Miles: 0.014 } } }).location?.location_accuracy).toBe(23);
    expect(run({ Location: { Latitude: 1, Longitude: 1, Accuracy: { Meters: 22.6 } } }).location?.location_accuracy).toBe(23);
  });

  it.each([
    [null, null],
    [5, "High"],
    [100, "High"],
    [101, "Medium"],
    [1000, "Medium"],
    [5000, "Low"],
  ])("accuracy %s m -> %s", (m, cat) => expect(accuracyCategory(m)).toBe(cat));

  it.each([
    ["gps", "GPS"],
    ["GPS", "GPS"],
    ["wifi", "WiFi"],
    ["cell", "Cellular"],
  ])("maps LocationMethod %s -> %s", (method, source) => {
    expect(run({ Location: { Latitude: 1, Longitude: 1, LocationMethod: method } }).location?.location_source).toBe(source);
  });

  it("passes an unknown LocationMethod through with a warning", () => {
    const r = run({ Location: { Latitude: 1, Longitude: 1, LocationMethod: "bluetooth" } });
    expect(r.location?.location_source).toBe("bluetooth");
    expect(codeList(r)).toEqual(["UNKNOWN_LOCATION_METHOD"]);
  });

  it("maps battery, signal and wifi, nulling out-of-range values", () => {
    const ok = run({ Battery: { Percentage: 65 }, Cellular: { Dbm: -100.456 }, Location: { Latitude: 1, Longitude: 1, WifiAccessPointUsedCount: 5 } });
    expect(ok.location).toMatchObject({ battery_level: 65, cellular_dbm: -100.46, wifi_access_points: 5 });
    const bad = run({ Battery: { Percentage: 140 }, Cellular: { Dbm: 10 } });
    expect(bad.location).toMatchObject({ battery_level: null, cellular_dbm: null });
  });
});

describe("values the database could not store", () => {
  it.each([
    [{ Accelerometer: { X: 1500, Y: 0, Z: 1, G: 1 } }, "VALUE_OUT_OF_RANGE"],
    [{ Accelerometer: { X: -32768, Y: 0, Z: 1, G: 1 } }, "SENSOR_SENTINEL_VALUE"],
    [{ Accelerometer: { X: 0, Y: 0, Z: 1, G: 5000 } }, "VALUE_OUT_OF_RANGE"],
    [{ Light: { Lux: 1e10 } }, "VALUE_OUT_OF_RANGE"],
    [{ Light: { Lux: 32767 } }, "SENSOR_SENTINEL_VALUE"],
    [{ Light: { Lux: "1e400" } }, "INVALID_TYPE"],
    [{ Humidity: { Percentage: 327.67 } }, "SENSOR_SENTINEL_VALUE"],
  ])("nulls %j with %s instead of storing it", (override, code) => {
    const r = run(override);
    expect(r.status).toBe("accepted");
    expect(codeList(r)).toContain(code);
  });

  it.each([
    [{ Location: { Latitude: 1, Longitude: 1, Accuracy: { Meters: 3e9 } } }, "location_accuracy"],
    [{ Location: { Latitude: 1, Longitude: 1, WifiAccessPointUsedCount: 1e12 } }, "wifi_access_points"],
  ])("nulls an impossible location field %j", (override, field) => {
    const r = run(override);
    expect(r.location?.[field as "location_accuracy"]).toBeNull();
    expect(codeList(r)).toContain("VALUE_OUT_OF_RANGE");
  });

  it("keeps a strong but real cellular signal", () => {
    expect(run({ Cellular: { Dbm: -45 } }).location?.cellular_dbm).toBe(-45);
  });
});

describe("EntryTimeUtc", () => {
  it("ignores a time without an offset instead of reading it in the server's timezone", () => {
    const r = run({ EntryTimeEpoch: undefined, EntryTimeUtc: "2025-02-10T19:27:26" });
    expect(r.status).toBe("rejected");
    expect(codeList(r)).toEqual(["INVALID_TIMESTAMP", "MISSING_TIMESTAMP"]);
  });

  it("rejects an impossible calendar date", () => {
    expect(run({ EntryTimeEpoch: undefined, EntryTimeUtc: "2025-02-30T08:00:00Z" }).status).toBe("rejected");
  });
});

describe("shipment", () => {
  it("prefers top-level ShipmentId and falls back to Shipment.Id", () => {
    expect(run({ ShipmentId: "S-1", Shipment: { Id: "S-2" } }).shipment?.shipment_id).toBe("S-1");
    expect(run({ Shipment: { Id: "S-2" } }).shipment?.shipment_id).toBe("S-2");
    expect(run({ Shipment: null }).shipment).toBeNull();
  });

  it("warns when Shipment.DeviceId names a different tracker", () => {
    expect(codeList(run({ Shipment: { Id: "S", DeviceId: "866088073468439" } }))).toEqual(["SHIPMENT_DEVICE_MISMATCH"]);
    expect(codeList(run({ Shipment: { Id: "S", DeviceId: "863257063350583" } }))).toEqual([]);
  });
});
