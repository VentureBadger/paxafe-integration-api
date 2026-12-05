import {
  ACCURACY_RANGE_M,
  accuracyCategory,
  BATTERY_RANGE,
  HUMIDITY_RANGE,
  inRange,
  IssueCollector,
  isObject,
  isSentinel,
  LUX_RANGE,
  num,
  obj,
  parseIsoWithOffset,
  plausibleTime,
  str,
  TEMPERATURE_RANGE_C,
  toNumber,
  validCoordinates,
  type Json,
} from "../transform/common";
import { roundOrNull } from "../transform/numbers";
import type { PxLocation, PxSensor } from "../transform/types";
import { NO_DEVICE, type AdapterContext, type AdapterResult, type DeviceIdentity, type NormalizedReading, type ProviderAdapter } from "./types";

// Illustrative format, not Elpro's real API: see README "The two adapters".

const PROVIDER = "Elpro";
const DEVICE_TYPE = "Passive";
const SERIAL_PATTERN = /^[A-Z0-9]{6,24}$/;
const MAX_ROWS = 2000;

type Measurand = "temperature" | "probe_temperature" | "humidity" | "light";

const RANGES: Record<Measurand, { min: number; max: number }> = {
  temperature: TEMPERATURE_RANGE_C,
  probe_temperature: TEMPERATURE_RANGE_C,
  humidity: HUMIDITY_RANGE,
  light: LUX_RANGE,
};

const CONVERTERS: Record<Measurand, Record<string, (v: number) => number>> = {
  temperature: { C: (v) => v, F: (v) => ((v - 32) * 5) / 9, K: (v) => v - 273.15 },
  probe_temperature: { C: (v) => v, F: (v) => ((v - 32) * 5) / 9, K: (v) => v - 273.15 },
  humidity: { "%RH": (v) => v, "%": (v) => v },
  light: { LX: (v) => v, LUX: (v) => v },
};

interface Channel {
  measurand: Measurand;
  column: number;
  toCanonical: (v: number) => number;
}

interface Series {
  start: number;
  intervalMs: number;
  rows: unknown[];
  width: number;
}

function parseIdentity(raw: Json, c: IssueCollector): DeviceIdentity {
  const serial = str(raw, "loggerSerial")?.toUpperCase() ?? null;
  if (!serial) {
    c.error("payload", "MISSING_DEVICE_IMEI", "loggerSerial", "loggerSerial is required (it becomes device_imei)");
  } else if (!SERIAL_PATTERN.test(serial)) {
    c.error("payload", "INVALID_DEVICE_IMEI", "loggerSerial", "loggerSerial must be 6-24 alphanumeric characters", raw.loggerSerial);
  }
  const valid = serial !== null && SERIAL_PATTERN.test(serial);
  return { device_id: str(raw, "loggerName") ?? serial, hardware_id: valid ? serial : null, entity_name: null, account_id: null };
}

function parseChannels(raw: Json, c: IssueCollector): Channel[] {
  if (!Array.isArray(raw.channels)) {
    c.error("payload", "INVALID_SERIES", "channels", "channels must be an array");
    return [];
  }
  const channels: Channel[] = [];
  raw.channels.forEach((ch, column) => {
    const path = `channels[${column}]`;
    const measurand = isObject(ch) ? str(ch, "measurand") : null;
    const unit = isObject(ch) ? (str(ch, "unit") ?? "").replace("°", "").toUpperCase() : "";
    const toCanonical = measurand && measurand in CONVERTERS ? CONVERTERS[measurand as Measurand][unit] : undefined;
    if (!toCanonical) {
      c.warn("sensor", "UNKNOWN_CHANNEL", path, `Unsupported channel ${JSON.stringify(ch)}; column ignored`);
    } else if (channels.some((existing) => existing.measurand === measurand)) {
      c.warn("sensor", "UNKNOWN_CHANNEL", path, `Duplicate ${measurand} channel; first one used`);
    } else {
      channels.push({ measurand: measurand as Measurand, column, toCanonical });
    }
  });
  if (!channels.some((ch) => ch.measurand === "temperature")) {
    c.warn("sensor", "MISSING_TEMPERATURE", "channels", "No temperature channel; temperature will be null");
  }
  return channels;
}

function parseSeries(raw: Json, c: IssueCollector): Series | null {
  const series = obj(raw, "series", "series", "payload", c);
  if (!series) {
    c.error("payload", "INVALID_SERIES", "series", "series is required");
    return null;
  }
  const start = parseIsoWithOffset(series.start);
  if (start === null) {
    c.error("payload", "INVALID_TIMESTAMP", "series.start", "series.start must be ISO-8601 with an explicit offset (e.g. 2025-02-10T08:00:00+01:00)", series.start);
  }
  const interval = num(series, "intervalSeconds", "series.intervalSeconds", "payload", c);
  if (interval === null || !Number.isInteger(interval) || interval <= 0) {
    c.error("payload", "INVALID_SERIES", "series.intervalSeconds", "intervalSeconds must be a positive integer", series.intervalSeconds);
  }
  const rows = series.values;
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > MAX_ROWS) {
    c.error("payload", "INVALID_SERIES", "series.values", `series.values must be an array of 1-${MAX_ROWS} rows`);
    return null;
  }
  if (start === null || c.hasError("payload")) return null;
  return { start, intervalMs: interval! * 1000, rows, width: Array.isArray(raw.channels) ? raw.channels.length : 0 };
}

function parseRow(row: unknown, i: number, series: Series, channels: Channel[], now: number, c: IssueCollector) {
  const path = `series.values[${i}]`;
  const timestamp = series.start + i * series.intervalMs;
  if (!Array.isArray(row) || row.length !== series.width) {
    c.error("sensor", "INVALID_SERIES", path, `Row ${i} must have one value per channel; row dropped`);
    return null;
  }
  if (!plausibleTime(timestamp, now, path, "sensor", c)) return null;

  const values: Partial<Record<Measurand, number | null>> = {};
  for (const ch of channels) {
    const cellPath = `${path}[${ch.column}]`;
    const cell = toNumber(row[ch.column], cellPath, "sensor", c);
    values[ch.measurand] = cell === null || isSentinel(cell, cellPath, "sensor", c) ? null : inRange(ch.toCanonical(cell), RANGES[ch.measurand], cellPath, "sensor", c);
  }
  return { timestamp, values };
}

function uploadFix(raw: Json, device: DeviceIdentity, now: number, c: IssueCollector): PxLocation | null {
  const loc = obj(raw, "uploadLocation", "uploadLocation", "location", c);
  if (!loc) return null;
  const uploadedAt = parseIsoWithOffset(raw.uploadedAt);
  if (uploadedAt === null) {
    c.error("location", "INVALID_TIMESTAMP", "uploadedAt", "uploadLocation present but uploadedAt is missing or has no offset; location dropped");
    return null;
  }
  if (!plausibleTime(uploadedAt, now, "uploadedAt", "location", c)) return null;
  const lat = num(loc, "lat", "uploadLocation.lat", "location", c);
  const lon = num(loc, "lon", "uploadLocation.lon", "location", c);
  if (!validCoordinates(lat, lon, "uploadLocation", c)) return null;

  const acc = inRange(num(loc, "accuracyM", "uploadLocation.accuracyM", "location", c), ACCURACY_RANGE_M, "uploadLocation.accuracyM", "location", c);
  const accuracy = acc === null ? null : Math.round(acc);
  const battery = inRange(num(raw, "battery", "battery", "location", c), BATTERY_RANGE, "battery", "location", c);
  const source = str(loc, "source");
  return {
    device_id: device.device_id!,
    device_imei: device.hardware_id!,
    timestamp: uploadedAt,
    provider: PROVIDER,
    type: DEVICE_TYPE,
    latitude: lat!,
    longitude: lon!,
    altitude: null,
    location_accuracy: accuracy,
    location_accuracy_category: accuracyCategory(accuracy),
    location_source: source === "gateway" ? "Gateway" : source,
    address: null,
    battery_level: battery === null ? null : Math.round(battery),
    cellular_dbm: null,
    cellular_network_type: null,
    cellular_operator: null,
    wifi_access_points: null,
  };
}

export function transformElpro(raw: unknown, ctx: AdapterContext): AdapterResult {
  const c = new IssueCollector();
  if (!isObject(raw)) {
    c.error("payload", "INVALID_PAYLOAD", "$", "Payload must be a JSON object");
    return { status: "rejected", device: NO_DEVICE, shipment: null, readings: [], issues: c.issues };
  }

  const device = parseIdentity(raw, c);
  const channels = parseChannels(raw, c);
  const series = parseSeries(raw, c);
  if (!series || !device.hardware_id || c.hasError("payload")) {
    return { status: "rejected", device, shipment: null, readings: [], issues: c.issues };
  }

  const readings: NormalizedReading[] = [];
  series.rows.forEach((row, i) => {
    const before = c.issues.length;
    const parsed = parseRow(row, i, series, channels, ctx.now, c);
    c.tagSince(before, i);
    if (!parsed) return;
    const sensor: PxSensor = {
      device_id: device.device_id!,
      device_imei: device.hardware_id!,
      timestamp: parsed.timestamp,
      provider: PROVIDER,
      type: DEVICE_TYPE,
      temperature: roundOrNull(parsed.values.temperature ?? null, 2),
      humidity: roundOrNull(parsed.values.humidity ?? null, 1),
      light_level: roundOrNull(parsed.values.light ?? null, 1),
      accelerometer: null,
      tilt: null,
      box_open: null,
    };
    const probe = roundOrNull(parsed.values.probe_temperature ?? null, 2);
    readings.push({ index: i, timestamp: parsed.timestamp, sensor, location: null, probe_temperature: probe, extras: {} });
  });

  const fixStart = c.issues.length;
  const fix = uploadFix(raw, device, ctx.now, c);
  const sameInstant = fix && readings.find((r) => r.timestamp === fix.timestamp);
  if (sameInstant) sameInstant.location = fix;
  else if (fix) readings.push({ index: series.rows.length, timestamp: fix.timestamp, sensor: null, location: fix, probe_temperature: null, extras: { kind: "upload_fix" } });
  c.tagSince(fixStart, sameInstant ? sameInstant.index : series.rows.length);

  const rowsDropped = readings.filter((r) => r.sensor).length < series.rows.length;
  const shipmentRef = str(raw, "shipmentRef");
  return {
    status: readings.length === 0 ? "rejected" : rowsDropped || c.hasError("location") ? "partial" : "accepted",
    device,
    shipment: shipmentRef ? { shipment_id: shipmentRef, public_shipment_id: null, description: null, carrier: null, ship_from: null, ship_to: null } : null,
    readings,
    issues: c.issues,
  };
}

export const elproAdapter: ProviderAdapter = {
  slug: "elpro",
  provider: PROVIDER,
  deviceType: DEVICE_TYPE,
  transformVersion: "elpro@2",
  description: "Passive data loggers (illustrative format): one upload = a time series of readings",
  transform: transformElpro,
};
