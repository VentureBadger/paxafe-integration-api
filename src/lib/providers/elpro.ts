import { checkRange, IssueCollector, isObject, num, obj, SENSOR_SENTINELS, str, TEMPERATURE_RANGE_C, type Json } from "../transform/common";
import { roundOrNull } from "../transform/numbers";
import type { PxLocation, PxSensor } from "../transform/types";
import type { AdapterContext, AdapterResult, NormalizedReading, ProviderAdapter } from "./types";

/**
 * Passive data logger adapter ("Elpro" in the PAXAFE provider enum).
 *
 * IMPORTANT: the payload format below is ILLUSTRATIVE. It is not Elpro's actual
 * API. It models how passive loggers typically upload, and was chosen to differ
 * from Tive on every axis the pipeline must abstract over:
 *
 *   - identity:  logger serial number, not an IMEI
 *   - shape:     one upload = a columnar time series of N readings
 *   - units:     per-channel units, Fahrenheit allowed
 *   - time:      ISO-8601 strings with offsets; offset-less times are rejected
 *                (a naive "08:00" is ambiguous across a cross-timezone lane)
 *   - location:  none per reading; only where the upload happened (gateway)
 *   - type:      "Passive"
 *
 * {
 *   "loggerSerial": "EP4F2A91C7",                  // -> device_imei (required)
 *   "loggerName": "Pallet-7",                      // -> device_id (defaults to serial)
 *   "shipmentRef": "CL-13686/PHARMA-SHIP",         // optional
 *   "battery": 87,                                 // percent, at upload
 *   "uploadedAt": "2025-02-10T20:30:00+01:00",
 *   "uploadLocation": { "lat": 40.81, "lon": -73.88, "accuracyM": 35, "source": "gateway" },
 *   "channels": [
 *     { "id": 1, "measurand": "temperature", "unit": "°F" },
 *     { "id": 2, "measurand": "humidity", "unit": "%RH" },
 *     { "id": 3, "measurand": "probe_temperature", "unit": "°C" }
 *   ],
 *   "series": {
 *     "start": "2025-02-10T08:00:00+01:00",
 *     "intervalSeconds": 900,
 *     "values": [[41.2, 45.2, 4.9], [41.5, null, 5.0]]   // one row per interval, one column per channel
 *   }
 * }
 */

const SERIAL_PATTERN = /^[A-Z0-9]{6,24}$/;
const MAX_ROWS = 2000;
const EARLIEST_VALID_MS = Date.UTC(2010, 0, 1);
const MAX_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;
/** ISO-8601 date-time that carries an explicit offset (Z or ±hh:mm). */
const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;

type Measurand = "temperature" | "probe_temperature" | "humidity" | "light";
const MEASURANDS = new Set<Measurand>(["temperature", "probe_temperature", "humidity", "light"]);

interface Channel {
  measurand: Measurand;
  column: number;
  toCanonical: (v: number) => number;
}

function parseIsoWithOffset(value: unknown): number | null {
  if (typeof value !== "string" || !ISO_WITH_OFFSET.test(value.trim())) return null;
  const ms = Date.parse(value.trim());
  return Number.isFinite(ms) ? ms : null;
}

function unitConverter(measurand: Measurand, unit: string | null): ((v: number) => number) | null {
  const u = (unit ?? "").replace("°", "").trim().toUpperCase();
  if (measurand === "temperature" || measurand === "probe_temperature") {
    if (u === "C") return (v) => v;
    if (u === "F") return (v) => ((v - 32) * 5) / 9;
    if (u === "K") return (v) => v - 273.15;
    return null;
  }
  if (measurand === "humidity") return u === "%RH" || u === "%" ? (v) => v : null;
  if (measurand === "light") return u === "LX" || u === "LUX" ? (v) => v : null;
  return null;
}

function parseChannels(raw: Json, c: IssueCollector): Channel[] {
  const list = raw.channels;
  if (!Array.isArray(list)) {
    c.error("payload", "INVALID_SERIES", "channels", "channels must be an array");
    return [];
  }
  const channels: Channel[] = [];
  const seen = new Set<Measurand>();
  list.forEach((ch, column) => {
    const path = `channels[${column}]`;
    if (!isObject(ch)) {
      c.warn("sensor", "UNKNOWN_CHANNEL", path, `${path} is not an object; column ignored`);
      return;
    }
    const measurand = str(ch, "measurand") as Measurand | null;
    if (!measurand || !MEASURANDS.has(measurand)) {
      c.warn("sensor", "UNKNOWN_CHANNEL", `${path}.measurand`, `Unsupported measurand "${str(ch, "measurand")}"; column ignored`);
      return;
    }
    if (seen.has(measurand)) {
      c.warn("sensor", "UNKNOWN_CHANNEL", path, `Duplicate ${measurand} channel; first one used`);
      return;
    }
    const convert = unitConverter(measurand, str(ch, "unit"));
    if (!convert) {
      c.warn("sensor", "UNKNOWN_CHANNEL", `${path}.unit`, `Unit "${str(ch, "unit")}" not supported for ${measurand}; column ignored`);
      return;
    }
    seen.add(measurand);
    channels.push({ measurand, column, toCanonical: convert });
  });
  if (!seen.has("temperature")) {
    c.warn("sensor", "MISSING_TEMPERATURE", "channels", "No temperature channel; temperature will be null");
  }
  return channels;
}

function emptyResult(c: IssueCollector, device: AdapterResult["device"]): AdapterResult {
  return { status: "rejected", device, shipment: null, readings: [], issues: c.issues };
}

export function transformElpro(raw: unknown, ctx: AdapterContext): AdapterResult {
  const c = new IssueCollector();
  const noDevice = { device_id: null, hardware_id: null, resolved_from_registry: false, entity_name: null, account_id: null };

  if (!isObject(raw)) {
    c.error("payload", "INVALID_PAYLOAD", "$", "Payload must be a JSON object");
    return emptyResult(c, noDevice);
  }

  /* identity */
  const serialRaw = str(raw, "loggerSerial");
  const serial = serialRaw?.toUpperCase() ?? null;
  if (!serial) c.error("payload", "MISSING_DEVICE_IMEI", "loggerSerial", "loggerSerial is required (it becomes device_imei)");
  else if (!SERIAL_PATTERN.test(serial)) {
    c.error("payload", "INVALID_DEVICE_IMEI", "loggerSerial", "loggerSerial must be 6-24 alphanumeric characters", serialRaw);
  }
  const deviceId = str(raw, "loggerName") ?? serial;
  const device = {
    device_id: deviceId,
    hardware_id: serial && SERIAL_PATTERN.test(serial) ? serial : null,
    resolved_from_registry: false,
    entity_name: null,
    account_id: null,
  };

  /* series */
  const series = obj(raw, "series", "series", "payload", c);
  const start = parseIsoWithOffset(series?.start);
  if (!series) c.error("payload", "INVALID_SERIES", "series", "series is required");
  else if (start === null) {
    c.error("payload", "INVALID_TIMESTAMP", "series.start", "series.start must be ISO-8601 with an explicit offset (e.g. 2025-02-10T08:00:00+01:00)", series.start);
  }
  const interval = num(series, "intervalSeconds", "series.intervalSeconds", "payload", c);
  if (series && (interval === null || !Number.isInteger(interval) || interval <= 0)) {
    c.error("payload", "INVALID_SERIES", "series.intervalSeconds", "intervalSeconds must be a positive integer", series.intervalSeconds);
  }
  const rows = series?.values;
  if (series && !Array.isArray(rows)) c.error("payload", "INVALID_SERIES", "series.values", "series.values must be an array of rows");
  else if (Array.isArray(rows) && rows.length === 0) c.error("payload", "INVALID_SERIES", "series.values", "series.values is empty");
  else if (Array.isArray(rows) && rows.length > MAX_ROWS) {
    c.error("payload", "INVALID_SERIES", "series.values", `At most ${MAX_ROWS} rows per upload (got ${rows.length})`);
  }
  const channels = parseChannels(raw, c);

  if (c.hasError("payload") || !device.hardware_id || !deviceId || start === null || !Array.isArray(rows)) {
    return emptyResult(c, device);
  }

  const shipmentRef = str(raw, "shipmentRef");
  const shipment = shipmentRef
    ? { shipment_id: shipmentRef, public_shipment_id: null, description: null, carrier: null, ship_from: null, ship_to: null }
    : null;
  const base = { device_id: deviceId, device_imei: device.hardware_id, provider: elproAdapter.provider, type: elproAdapter.deviceType };

  /* readings */
  const readings: NormalizedReading[] = [];
  let dropped = 0;
  rows.forEach((row, i) => {
    const ts = start + i * (interval as number) * 1000;
    const path = `series.values[${i}]`;
    const fail = (code: "INVALID_SERIES" | "TIMESTAMP_IN_FUTURE" | "TIMESTAMP_TOO_OLD", message: string) => {
      c.issues.push({ code, severity: "error", scope: "sensor", field: path, message, reading_index: i });
      dropped++;
    };
    if (!Array.isArray(row) || row.length !== (raw.channels as unknown[]).length) {
      fail("INVALID_SERIES", `Row ${i} must have one value per channel; row dropped`);
      return;
    }
    if (ts > ctx.now + MAX_FUTURE_SKEW_MS) return fail("TIMESTAMP_IN_FUTURE", `Row ${i} is more than 24h in the future; row dropped`);
    if (ts < EARLIEST_VALID_MS) return fail("TIMESTAMP_TOO_OLD", `Row ${i} predates 2010; row dropped`);

    const before = c.issues.length;
    const values: Partial<Record<Measurand, number | null>> = {};
    for (const ch of channels) {
      const cellPath = `${path}[${ch.column}]`;
      const cell = num({ v: row[ch.column] }, "v", cellPath, "sensor", c);
      let v: number | null = null;
      if (cell !== null && SENSOR_SENTINELS.has(cell)) {
        // Sentinels are checked on the raw value, before unit conversion.
        v = checkRange(cell, cellPath, "sensor", c, {}, { sentinels: true });
      } else if (cell !== null) {
        const range =
          ch.measurand === "humidity" ? { min: 0, max: 100 } : ch.measurand === "light" ? { min: 0 } : TEMPERATURE_RANGE_C;
        v = checkRange(ch.toCanonical(cell), cellPath, "sensor", c, range);
      }
      values[ch.measurand] = v;
    }
    for (const issue of c.issues.slice(before)) issue.reading_index = i;

    const sensor: PxSensor = {
      ...base,
      timestamp: ts,
      temperature: roundOrNull(values.temperature ?? null, 2),
      humidity: roundOrNull(values.humidity ?? null, 1),
      light_level: roundOrNull(values.light ?? null, 1),
      accelerometer: null,
      tilt: null,
      box_open: null,
    };
    readings.push({ timestamp: ts, sensor, location: null, probe_temperature: roundOrNull(values.probe_temperature ?? null, 2), extras: {} });
  });

  /* location: only where the upload happened */
  const uploadedAt = parseIsoWithOffset(raw.uploadedAt);
  const loc = obj(raw, "uploadLocation", "uploadLocation", "location", c);
  if (loc) {
    const lat = num(loc, "lat", "uploadLocation.lat", "location", c);
    const lon = num(loc, "lon", "uploadLocation.lon", "location", c);
    if (uploadedAt === null) {
      c.error("location", "INVALID_TIMESTAMP", "uploadedAt", "uploadLocation present but uploadedAt is missing or has no offset; location dropped");
    } else if (lat === null || lon === null || lat < -90 || lat > 90 || lon < -180 || lon > 180 || (lat === 0 && lon === 0)) {
      c.error("location", "INVALID_COORDINATES", "uploadLocation", `Upload location (${lat}, ${lon}) is invalid; location dropped`);
    } else {
      const acc = num(loc, "accuracyM", "uploadLocation.accuracyM", "location", c);
      const accuracy = acc === null || acc < 0 ? null : Math.round(acc);
      const battery = checkRange(num(raw, "battery", "battery", "location", c), "battery", "location", c, { min: 0, max: 100 });
      const location: PxLocation = {
        ...base,
        timestamp: uploadedAt,
        latitude: lat,
        longitude: lon,
        altitude: null,
        location_accuracy: accuracy,
        location_accuracy_category: accuracy === null ? null : accuracy <= 100 ? "High" : accuracy <= 1000 ? "Medium" : "Low",
        location_source: str(loc, "source") === "gateway" ? "Gateway" : str(loc, "source"),
        address: null,
        battery_level: battery === null ? null : Math.round(battery),
        cellular_dbm: null,
        cellular_network_type: null,
        cellular_operator: null,
        wifi_access_points: null,
      };
      // Pair it with the sensor reading at the same instant if there is one.
      const same = readings.find((r) => r.timestamp === uploadedAt);
      if (same) same.location = location;
      else readings.push({ timestamp: uploadedAt, sensor: null, location, probe_temperature: null, extras: { kind: "upload_fix" } });
    }
  }

  const locationDropped = c.hasError("location");
  return {
    status: readings.length === 0 ? "rejected" : dropped > 0 || locationDropped ? "partial" : "accepted",
    device,
    shipment,
    readings,
    issues: c.issues,
  };
}

export const elproAdapter: ProviderAdapter = {
  slug: "elpro",
  provider: "Elpro",
  deviceType: "Passive",
  transformVersion: "elpro@1",
  description: "Passive data loggers (illustrative format): one upload = a time series of readings",
  transform: transformElpro,
};
