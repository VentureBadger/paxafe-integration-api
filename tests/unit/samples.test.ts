import { describe, expect, it } from "vitest";
import pxLocationSchema from "@/contracts/px-location-schema.json";
import pxSensorSchema from "@/contracts/px-sensor-schema.json";
import { validateContract } from "@/lib/transform/contract";
import { transformTive } from "@/lib/transform/tive";
import samples from "../fixtures/sample-tive-payloads.json";

const NOW = Date.UTC(2026, 0, 1);
const sample = (name: string) => {
  const s = samples.payloads.find((p) => p.name === name);
  if (!s) throw new Error(`no sample named ${name}`);
  return s.payload;
};
const codes = (r: ReturnType<typeof transformTive>) => r.issues.map((i) => `${i.severity}:${i.code}`).sort();

describe("every provided sample", () => {
  it.each(samples.payloads.map((p) => [p.name, p.payload] as const))("%s -> records satisfy the PAXAFE schemas", (_n, payload) => {
    const r = transformTive(payload, { now: NOW });
    if (r.sensor) expect(validateContract("sensor", r.sensor)).toEqual({ valid: true, errors: [] });
    if (r.location) expect(validateContract("location", r.location)).toEqual({ valid: true, errors: [] });
  });

  // One row per sample: what we expect to happen and why. This is the integration's behavioural spec.
  it.each([
    ["Standard Temperature Shipment", "accepted", ["warning:SHIPMENT_DEVICE_MISMATCH"]],
    ["Device A571992 Reading", "partial", ["error:INVALID_COORDINATES"]], // latitude 95
    ["GPS Location Shipment", "accepted", []],
    ["Vaccine Shipment Checkpoint", "accepted", ["warning:SENSOR_SENTINEL_VALUE"]], // probe 327.67
    ["Device Name Only", "rejected", ["error:MISSING_DEVICE_IMEI"]], // resolvable via registry at ingest time
    ["Biologics Replenishment Shipment", "accepted", ["warning:TIMESTAMP_UNIT_NORMALIZED"]], // epoch in seconds
    ["Cellular Location Only", "accepted", ["warning:SENSOR_SENTINEL_VALUE"]], // probe -32768
    [
      "Standard Temperature Shipment Update",
      "accepted",
      [
        "warning:NUMERIC_STRING_COERCED",
        "warning:NUMERIC_STRING_COERCED",
        "warning:NUMERIC_STRING_COERCED",
        "warning:SHIPMENT_DEVICE_MISMATCH",
      ],
    ],
    ["Device A571992 Follow-up Reading", "partial", ["error:INVALID_COORDINATES"]], // longitude -200
    ["Clinical Supply Shipment", "accepted", []],
    ["Minimal Data Payload", "accepted", []],
    ["Vaccine Shipment Southbound", "accepted", ["warning:TIMESTAMP_MISMATCH"]], // EntryTimeUtc is 5h off
    ["Entity and Device Name", "rejected", ["error:MISSING_DEVICE_IMEI"]], // unknown DeviceName, no IMEI
  ])("%s -> %s", (name, status, expectedCodes) => {
    const r = transformTive(sample(name), { now: NOW });
    expect(r.status).toBe(status);
    expect(codes(r)).toEqual([...expectedCodes].sort());
  });
});

describe("Standard Temperature Shipment (the reference example)", () => {
  const r = transformTive(sample("Standard Temperature Shipment"), { now: NOW });

  it("sensor record equals the example in px-sensor-schema.json exactly", () => {
    expect(r.sensor).toEqual(pxSensorSchema.examples[0]);
  });

  it("location record equals the example in px-location-schema.json, plus the parsed street", () => {
    // Deliberate deviation: the schema example leaves street null although the
    // FormattedAddress contains "114 Hunts Point Market". We populate it (see README).
    const expected = structuredClone(pxLocationSchema.examples[0]);
    expected.address.street = "114 Hunts Point Market" as never;
    expect(r.location).toEqual(expected);
  });

  it("keeps telemetry PAXAFE has no field for", () => {
    expect(r.meta).toMatchObject({
      probe_temperature: 9.94,
      account_id: 478,
      entity_name: "A571992",
      battery_estimation: "N/A",
      battery_is_charging: false,
      cellular_signal_strength: "Poor",
      geolocation_source_name: "skyhook",
      cell_tower_count: 1,
    });
    expect(r.meta.shipment).toEqual({
      shipment_id: "CL-13686/PHARMA-SHIP/COLD-LOGISTICS",
      public_shipment_id: "40X614N4WC",
      description: null,
      carrier: "EXCALIBUR",
      ship_from: { latitude: 26.09891, longitude: -98.18494, address: "1460 E Hi Line Rd, Pharr, TX 78577, USA" },
      ship_to: { latitude: 40.815468, longitude: -73.8805, address: "772 Edgewater Rd, Bronx, NY 10474, USA" },
    });
  });
});

describe("sample-specific behaviour", () => {
  it("normalizes an epoch in seconds to milliseconds (Biologics)", () => {
    const r = transformTive(sample("Biologics Replenishment Shipment"), { now: NOW });
    expect(r.sensor?.timestamp).toBe(1739561246000);
    expect(new Date(r.sensor!.timestamp).toISOString()).toBe("2025-02-14T19:27:26.000Z"); // matches EntryTimeUtc
  });

  it("parses numeric strings (Standard Update)", () => {
    const r = transformTive(sample("Standard Temperature Shipment Update"), { now: NOW });
    expect(r.sensor?.temperature).toBe(10.5);
    expect(r.location?.cellular_dbm).toBe(-100);
  });

  it("drops sentinel probe values but keeps the valid primary temperature", () => {
    const checkpoint = transformTive(sample("Vaccine Shipment Checkpoint"), { now: NOW });
    expect(checkpoint.sensor?.temperature).toBe(4.63);
    expect(checkpoint.meta.probe_temperature).toBeNull();
    const cell = transformTive(sample("Cellular Location Only"), { now: NOW });
    expect(cell.sensor?.temperature).toBe(-18.5);
    expect(cell.meta.probe_temperature).toBeNull();
  });

  it("keeps the sensor record when only the coordinates are invalid", () => {
    const r = transformTive(sample("Device A571992 Reading"), { now: NOW });
    expect(r.location).toBeNull();
    expect(r.sensor).toMatchObject({ device_id: "A571992", device_imei: "863257063350583", temperature: 10 });
  });

  it("maps cell triangulation to Cellular / Medium accuracy", () => {
    const r = transformTive(sample("Cellular Location Only"), { now: NOW });
    expect(r.location).toMatchObject({ location_source: "Cellular", location_accuracy: 500, location_accuracy_category: "Medium" });
  });

  it("handles a payload with only core fields", () => {
    const r = transformTive(sample("Minimal Data Payload"), { now: NOW });
    expect(r.sensor).toEqual({
      device_id: "D456789",
      device_imei: "866088073468442",
      timestamp: 1739474846000,
      provider: "Tive",
      type: "Active",
      temperature: 22,
      humidity: null,
      light_level: null,
      accelerometer: null,
      tilt: null,
      box_open: null,
    });
    expect(r.location).toMatchObject({ latitude: 35.6762, longitude: 139.6503, address: null, location_accuracy: null });
  });

  it("uses DeviceName (not EntityName) as device_id", () => {
    const r = transformTive(sample("Entity and Device Name"), { now: NOW, resolvedImei: "866088073468499" });
    expect(r.sensor?.device_id).toBe("Ship33CABOL");
    expect(r.meta.entity_name).toBe("A571992");
  });

  it("accepts a DeviceName-only payload once the registry resolves its IMEI", () => {
    const r = transformTive(sample("Device Name Only"), { now: NOW, resolvedImei: "863257063350583" });
    expect(r.status).toBe("accepted");
    expect(r.sensor?.device_imei).toBe("863257063350583");
    expect(r.meta.imei_resolved_from_registry).toBe(true);
    expect(codes(r)).toEqual(["warning:DEVICE_IMEI_RESOLVED"]);
  });
});
