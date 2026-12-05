import { describe, expect, it } from "vitest";
import pxLocationSchema from "@/contracts/px-location-schema.json";
import pxSensorSchema from "@/contracts/px-sensor-schema.json";
import { transformTive } from "@/lib/providers/tive";
import { contractErrors } from "@/lib/transform/contract";
import samples from "../fixtures/sample-tive-payloads.json";

const NOW = Date.UTC(2026, 0, 1);
const sample = (name: string) => {
  const s = samples.payloads.find((p) => p.name === name);
  if (!s) throw new Error(`no sample named ${name}`);
  return s.payload;
};
const tive = (raw: unknown, resolvedHardwareId: string | null = null) => {
  const r = transformTive(raw, { now: NOW, resolvedHardwareId });
  const reading = r.readings[0];
  return { ...r, reading, sensor: reading?.sensor ?? null, location: reading?.location ?? null };
};
const codes = (r: ReturnType<typeof tive>) => r.issues.map((i) => `${i.severity}:${i.code}`).sort();

describe("every provided sample", () => {
  it.each(samples.payloads.map((p) => [p.name, p.payload] as const))("%s -> records satisfy the PAXAFE schemas", (_n, payload) => {
    const r = tive(payload);
    if (r.sensor) expect(contractErrors("sensor", r.sensor)).toEqual([]);
    if (r.location) expect(contractErrors("location", r.location)).toEqual([]);
  });

  const STRINGS = ["warning:NUMERIC_STRING_COERCED", "warning:NUMERIC_STRING_COERCED", "warning:NUMERIC_STRING_COERCED"];
  it.each([
    ["Standard Temperature Shipment", "accepted", ["warning:SHIPMENT_DEVICE_MISMATCH"], "Shipment.DeviceId names another tracker"],
    ["Device A571992 Reading", "partial", ["error:INVALID_COORDINATES"], "latitude 95"],
    ["GPS Location Shipment", "accepted", [], "clean"],
    ["Vaccine Shipment Checkpoint", "accepted", ["warning:SENSOR_SENTINEL_VALUE"], "probe 327.67"],
    ["Device Name Only", "rejected", ["error:MISSING_DEVICE_IMEI"], "no IMEI until the registry resolves the name"],
    ["Biologics Replenishment Shipment", "accepted", ["warning:TIMESTAMP_UNIT_NORMALIZED"], "epoch in seconds"],
    ["Cellular Location Only", "accepted", ["warning:SENSOR_SENTINEL_VALUE"], "probe -32768"],
    ["Standard Temperature Shipment Update", "accepted", [...STRINGS, "warning:SHIPMENT_DEVICE_MISMATCH"], "numbers sent as strings"],
    ["Device A571992 Follow-up Reading", "partial", ["error:INVALID_COORDINATES"], "longitude -200"],
    ["Clinical Supply Shipment", "accepted", [], "clean"],
    ["Minimal Data Payload", "accepted", [], "core fields only"],
    ["Vaccine Shipment Southbound", "accepted", ["warning:TIMESTAMP_MISMATCH"], "EntryTimeUtc is exactly 5h off"],
    ["Entity and Device Name", "rejected", ["error:MISSING_DEVICE_IMEI"], "unknown DeviceName, no IMEI"],
  ])("%s -> %s (%s)", (name, status, expectedCodes) => {
    const r = tive(sample(name));
    expect(r.status).toBe(status);
    expect(codes(r)).toEqual([...expectedCodes].sort());
  });
});

describe("Standard Temperature Shipment (the reference example)", () => {
  const r = tive(sample("Standard Temperature Shipment"));

  it("sensor record equals the example in px-sensor-schema.json exactly", () => {
    expect(r.sensor).toEqual(pxSensorSchema.examples[0]);
  });

  it("location record equals the example in px-location-schema.json exactly", () => {
    expect(r.location).toEqual(pxLocationSchema.examples[0]);
  });

  it("keeps telemetry PAXAFE has no field for", () => {
    expect(r.reading.probe_temperature).toBe(9.94);
    expect(r.device).toMatchObject({ account_id: 478, entity_name: "A571992" });
    expect(r.reading.extras).toEqual({
      battery_estimation: "N/A",
      battery_is_charging: false,
      cellular_signal_strength: "Poor",
      geolocation_source_name: "skyhook",
      cell_tower_count: 1,
    });
    expect(r.shipment).toEqual({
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
    const r = tive(sample("Biologics Replenishment Shipment"));
    expect(r.sensor?.timestamp).toBe(1739561246000);
    expect(new Date(r.sensor!.timestamp).toISOString()).toBe("2025-02-14T19:27:26.000Z");
  });

  it("parses numeric strings (Standard Update)", () => {
    const r = tive(sample("Standard Temperature Shipment Update"));
    expect(r.sensor?.temperature).toBe(10.5);
    expect(r.location?.cellular_dbm).toBe(-100);
  });

  it("drops sentinel probe values but keeps the valid primary temperature", () => {
    const checkpoint = tive(sample("Vaccine Shipment Checkpoint"));
    expect(checkpoint.sensor?.temperature).toBe(4.63);
    expect(checkpoint.reading.probe_temperature).toBeNull();
    const cell = tive(sample("Cellular Location Only"));
    expect(cell.sensor?.temperature).toBe(-18.5);
    expect(cell.reading.probe_temperature).toBeNull();
  });

  it("keeps the sensor record when only the coordinates are invalid", () => {
    const r = tive(sample("Device A571992 Reading"));
    expect(r.location).toBeNull();
    expect(r.sensor).toMatchObject({ device_id: "A571992", device_imei: "863257063350583", temperature: 10 });
  });

  it("maps cell triangulation to Cellular / Medium accuracy", () => {
    const r = tive(sample("Cellular Location Only"));
    expect(r.location).toMatchObject({ location_source: "Cellular", location_accuracy: 500, location_accuracy_category: "Medium" });
  });

  it("handles a payload with only core fields", () => {
    const r = tive(sample("Minimal Data Payload"));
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
    const r = tive(sample("Entity and Device Name"), "866088073468499");
    expect(r.sensor?.device_id).toBe("Ship33CABOL");
    expect(r.device.entity_name).toBe("A571992");
  });

  it("accepts a DeviceName-only payload once the registry resolves its IMEI", () => {
    const r = tive(sample("Device Name Only"), "863257063350583");
    expect(r.status).toBe("accepted");
    expect(r.sensor?.device_imei).toBe("863257063350583");
    expect(codes(r)).toEqual(["warning:DEVICE_IMEI_RESOLVED"]);
  });
});
