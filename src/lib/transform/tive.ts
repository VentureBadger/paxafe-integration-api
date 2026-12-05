import { parseFormattedAddress } from "./address";
import {
  bool,
  checkRange,
  IssueCollector,
  isObject,
  num,
  obj,
  str,
  temperatureC,
  type Json,
} from "./common";

import { coerceNumber, roundOrNull } from "./numbers";
import {
  DEVICE_TYPE,
  PROVIDER,
  type AccuracyCategory,
  type PxAccelerometer,
  type PxLocation,
  type PxSensor,
  type ReadingMeta,
  type ShipmentInfo,
  type TransformResult,
} from "./types";

/* ------------------------------------------------------------------------ */
/* Tunables. Each one is a documented assumption (see README "Assumptions"). */
/* ------------------------------------------------------------------------ */

/** Accuracy radius (m) -> category. GPS/WiFi fixes land in High; cell triangulation in Medium/Low. */
export const ACCURACY_THRESHOLDS_M = { high: 100, medium: 1000 } as const;

/** Epoch values below this are seconds, above MICROS_THRESHOLD are microseconds. */
const SECONDS_THRESHOLD = 1e11; // 1e11 ms = 1973-03-03; 1e11 s = year 5138
const MICROS_THRESHOLD = 1e14; // 1e14 ms = year 5138
const EARLIEST_VALID_MS = Date.UTC(2010, 0, 1);
const MAX_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;
const UTC_MISMATCH_TOLERANCE_MS = 1000;

const LOCATION_SOURCES: Record<string, string> = { gps: "GPS", wifi: "WiFi", cell: "Cellular" };
const IMEI_PATTERN = /^[0-9]{15}$/;

/* ------------------------------------------------------------------------ */

/* --------------------------------- identity ------------------------------ */

/**
 * The PAXAFE contract requires an IMEI. When Tive omits DeviceId we may still
 * know it: DeviceName is programmed into device memory and we have seen it
 * paired with an IMEI before. The caller does that lookup (it needs the DB)
 * and passes the result in. This returns the name to look up, or null if no
 * lookup is needed.
 */
export function deviceNameNeedingImeiLookup(raw: unknown): string | null {
  if (!isObject(raw)) return null;
  if (raw.DeviceId !== undefined && raw.DeviceId !== null && raw.DeviceId !== "") return null;
  return str(raw, "DeviceName");
}

function resolveIdentity(raw: Json, resolvedImei: string | null | undefined, c: IssueCollector) {
  const deviceName = str(raw, "DeviceName");
  if (!deviceName) {
    c.error("payload", "MISSING_DEVICE_NAME", "DeviceName", "DeviceName is required (it becomes device_id)");
  }

  let imei: string | null = null;
  let resolved = false;
  const rawId = raw.DeviceId;
  if (typeof rawId === "number" && Number.isSafeInteger(rawId)) {
    imei = String(rawId);
    c.warn("payload", "DEVICE_IMEI_COERCED", "DeviceId", "DeviceId was sent as a number; converted to string", rawId);
  } else if (typeof rawId === "string" && rawId.trim() !== "") {
    imei = rawId.trim();
  }

  if (imei !== null) {
    if (!IMEI_PATTERN.test(imei)) {
      c.error("payload", "INVALID_DEVICE_IMEI", "DeviceId", "DeviceId must be a 15-digit IMEI", rawId);
      imei = null;
    }
  } else if (rawId !== undefined && rawId !== null && rawId !== "") {
    c.error("payload", "INVALID_DEVICE_IMEI", "DeviceId", "DeviceId must be a 15-digit IMEI string", rawId);
  } else if (resolvedImei) {
    imei = resolvedImei;
    resolved = true;
    c.warn(
      "payload",
      "DEVICE_IMEI_RESOLVED",
      "DeviceId",
      `DeviceId missing; resolved to ${resolvedImei} from previously seen DeviceName "${deviceName}"`,
    );
  } else {
    c.error(
      "payload",
      "MISSING_DEVICE_IMEI",
      "DeviceId",
      deviceName
        ? `DeviceId missing and DeviceName "${deviceName}" is not linked to a known IMEI`
        : "DeviceId missing",
    );
  }

  return { deviceName, imei, resolved };
}

/* -------------------------------- timestamp ------------------------------ */

function resolveTimestamp(raw: Json, now: number, c: IssueCollector): number | null {
  const epochRaw = num(raw, "EntryTimeEpoch", "EntryTimeEpoch", "payload", c);
  const utcStr = str(raw, "EntryTimeUtc");
  const utcMs = utcStr !== null ? Date.parse(utcStr) : NaN;
  const utcValid = Number.isFinite(utcMs);

  let ts: number | null = null;
  if (epochRaw !== null) {
    if (!Number.isInteger(epochRaw) || epochRaw < 0) {
      c.error("payload", "INVALID_TIMESTAMP", "EntryTimeEpoch", "EntryTimeEpoch must be a non-negative integer", epochRaw);
    } else if (epochRaw < SECONDS_THRESHOLD) {
      ts = epochRaw * 1000;
      c.warn(
        "payload",
        "TIMESTAMP_UNIT_NORMALIZED",
        "EntryTimeEpoch",
        `EntryTimeEpoch ${epochRaw} looks like seconds; converted to milliseconds`,
        epochRaw,
      );
    } else if (epochRaw >= MICROS_THRESHOLD) {
      ts = Math.floor(epochRaw / 1000);
      c.warn(
        "payload",
        "TIMESTAMP_UNIT_NORMALIZED",
        "EntryTimeEpoch",
        `EntryTimeEpoch ${epochRaw} looks like microseconds; converted to milliseconds`,
        epochRaw,
      );
    } else {
      ts = epochRaw;
    }
  }

  if (ts === null && !c.hasError("payload") && utcValid) {
    ts = utcMs;
    c.warn("payload", "TIMESTAMP_FROM_UTC_STRING", "EntryTimeUtc", "EntryTimeEpoch missing; used EntryTimeUtc");
  } else if (ts !== null && utcValid && Math.abs(ts - utcMs) > UTC_MISMATCH_TOLERANCE_MS) {
    const diffMs = ts - utcMs;
    const wholeQuarterHours = Math.abs(diffMs) % (15 * 60_000) === 0;
    const hint = wholeQuarterHours
      ? ` (offset of exactly ${diffMs / 3_600_000}h: EntryTimeUtc looks like local time labelled as UTC)`
      : "";
    c.warn(
      "payload",
      "TIMESTAMP_MISMATCH",
      "EntryTimeUtc",
      `EntryTimeEpoch (${new Date(ts).toISOString()}) and EntryTimeUtc (${utcStr}) disagree${hint}; EntryTimeEpoch kept`,
      { diff_ms: diffMs },
    );
  }

  if (ts === null) {
    if (!c.hasError("payload")) {
      c.error("payload", "MISSING_TIMESTAMP", "EntryTimeEpoch", "EntryTimeEpoch (or a valid EntryTimeUtc) is required");
    }
    return null;
  }
  if (ts < EARLIEST_VALID_MS) {
    c.error("payload", "TIMESTAMP_TOO_OLD", "EntryTimeEpoch", `Timestamp ${new Date(ts).toISOString()} predates 2010`, ts);
    return null;
  }
  if (ts > now + MAX_FUTURE_SKEW_MS) {
    c.error(
      "payload",
      "TIMESTAMP_IN_FUTURE",
      "EntryTimeEpoch",
      `Timestamp ${new Date(ts).toISOString()} is more than 24h in the future`,
      ts,
    );
    return null;
  }
  return ts;
}

/* --------------------------------- shipment ------------------------------ */

function endpoint(block: Json | null, path: string, c: IssueCollector) {
  if (!block) return null;
  return {
    latitude: num(block, "Latitude", `${path}.Latitude`, "location", c),
    longitude: num(block, "Longitude", `${path}.Longitude`, "location", c),
    address: str(block, "FormattedAddress"),
  };
}

function resolveShipment(raw: Json, imei: string | null, c: IssueCollector): ShipmentInfo | null {
  const ship = obj(raw, "Shipment", "Shipment", "location", c);
  const id = str(raw, "ShipmentId") ?? str(ship, "Id");
  if (!id) return null;

  const shipDevice = str(ship, "DeviceId");
  if (shipDevice && imei && shipDevice !== imei) {
    c.warn(
      "payload",
      "SHIPMENT_DEVICE_MISMATCH",
      "Shipment.DeviceId",
      `Shipment.DeviceId (${shipDevice}) differs from DeviceId (${imei}); the reading is attributed to DeviceId`,
    );
  }

  return {
    shipment_id: id,
    public_shipment_id: str(raw, "PublicShipmentId"),
    description: str(ship, "Description"),
    carrier: str(ship, "Carrier"),
    ship_from: endpoint(obj(ship ?? {}, "ShipFrom", "Shipment.ShipFrom", "location", c), "Shipment.ShipFrom", c),
    ship_to: endpoint(obj(ship ?? {}, "ShipTo", "Shipment.ShipTo", "location", c), "Shipment.ShipTo", c),
  };
}

/* --------------------------------- records ------------------------------- */

function buildSensor(raw: Json, deviceId: string, imei: string, ts: number, c: IssueCollector): PxSensor {
  const tempBlock = obj(raw, "Temperature", "Temperature", "sensor", c);
  if (!tempBlock) {
    c.warn("sensor", "MISSING_TEMPERATURE", "Temperature", "Temperature block missing; temperature is null");
  }
  const temperature = temperatureC(tempBlock, "Temperature", "sensor", c);

  const humidity = checkRange(
    num(obj(raw, "Humidity", "Humidity", "sensor", c), "Percentage", "Humidity.Percentage", "sensor", c),
    "Humidity.Percentage",
    "sensor",
    c,
    { min: 0, max: 100 },
  );
  const lux = checkRange(
    num(obj(raw, "Light", "Light", "sensor", c), "Lux", "Light.Lux", "sensor", c),
    "Light.Lux",
    "sensor",
    c,
    { min: 0 },
  );

  const accelBlock = obj(raw, "Accelerometer", "Accelerometer", "sensor", c);
  let accelerometer: PxAccelerometer | null = null;
  if (accelBlock) {
    const a: PxAccelerometer = {
      x: roundOrNull(num(accelBlock, "X", "Accelerometer.X", "sensor", c), 3),
      y: roundOrNull(num(accelBlock, "Y", "Accelerometer.Y", "sensor", c), 3),
      z: roundOrNull(num(accelBlock, "Z", "Accelerometer.Z", "sensor", c), 3),
      magnitude: roundOrNull(
        checkRange(num(accelBlock, "G", "Accelerometer.G", "sensor", c), "Accelerometer.G", "sensor", c, { min: 0 }),
        3,
      ),
    };
    accelerometer = Object.values(a).every((v) => v === null) ? null : a;
  }

  return {
    device_id: deviceId,
    device_imei: imei,
    timestamp: ts,
    provider: PROVIDER,
    type: DEVICE_TYPE,
    temperature: roundOrNull(temperature, 2),
    humidity: roundOrNull(humidity, 1),
    light_level: roundOrNull(lux, 1),
    accelerometer,
    tilt: null, // Tive does not report tilt
    box_open: null, // Tive does not report box-open
  };
}

export function accuracyCategory(meters: number | null): AccuracyCategory | null {
  if (meters === null) return null;
  if (meters <= ACCURACY_THRESHOLDS_M.high) return "High";
  if (meters <= ACCURACY_THRESHOLDS_M.medium) return "Medium";
  return "Low";
}

function buildLocation(raw: Json, deviceId: string, imei: string, ts: number, c: IssueCollector): PxLocation | null {
  const loc = obj(raw, "Location", "Location", "location", c);
  if (!loc) {
    c.error("location", "MISSING_LOCATION", "Location", "Location block missing; no location record produced");
    return null;
  }

  const lat = num(loc, "Latitude", "Location.Latitude", "location", c);
  const lon = num(loc, "Longitude", "Location.Longitude", "location", c);
  if (lat === null || lon === null) {
    c.error("location", "MISSING_LOCATION", "Location", "Latitude and Longitude are required; no location record produced");
    return null;
  }
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    c.error(
      "location",
      "INVALID_COORDINATES",
      "Location",
      `Coordinates (${lat}, ${lon}) are out of range; no location record produced`,
      { latitude: lat, longitude: lon },
    );
    return null;
  }
  if (lat === 0 && lon === 0) {
    c.error(
      "location",
      "NULL_ISLAND_COORDINATES",
      "Location",
      "Coordinates (0, 0) indicate a failed fix; no location record produced",
    );
    return null;
  }

  // Accuracy: prefer Meters, fall back to Kilometers / Miles.
  const acc = obj(loc, "Accuracy", "Location.Accuracy", "location", c);
  let accuracyM = num(acc, "Meters", "Location.Accuracy.Meters", "location", c);
  if (accuracyM === null) {
    const km = num(acc, "Kilometers", "Location.Accuracy.Kilometers", "location", c);
    const mi = num(acc, "Miles", "Location.Accuracy.Miles", "location", c);
    accuracyM = km !== null ? km * 1000 : mi !== null ? mi * 1609.344 : null;
  }
  accuracyM = checkRange(accuracyM, "Location.Accuracy.Meters", "location", c, { min: 0 });
  const accuracyInt = accuracyM === null ? null : Math.round(accuracyM);

  const method = str(loc, "LocationMethod");
  let source: string | null = null;
  if (method) {
    source = LOCATION_SOURCES[method.toLowerCase()] ?? method;
    if (!LOCATION_SOURCES[method.toLowerCase()]) {
      c.warn("location", "UNKNOWN_LOCATION_METHOD", "Location.LocationMethod", `Unknown LocationMethod "${method}"; passed through`);
    }
  }

  const battery = checkRange(
    num(obj(raw, "Battery", "Battery", "location", c), "Percentage", "Battery.Percentage", "location", c),
    "Battery.Percentage",
    "location",
    c,
    { min: 0, max: 100 },
  );
  const dbm = checkRange(
    num(obj(raw, "Cellular", "Cellular", "location", c), "Dbm", "Cellular.Dbm", "location", c),
    "Cellular.Dbm",
    "location",
    c,
    { min: -150, max: -50 },
  );
  const wifi = checkRange(
    num(loc, "WifiAccessPointUsedCount", "Location.WifiAccessPointUsedCount", "location", c),
    "Location.WifiAccessPointUsedCount",
    "location",
    c,
    { min: 0 },
  );

  return {
    device_id: deviceId,
    device_imei: imei,
    timestamp: ts,
    provider: PROVIDER,
    type: DEVICE_TYPE,
    latitude: lat,
    longitude: lon,
    altitude: null, // Tive does not report altitude
    location_accuracy: accuracyInt,
    location_accuracy_category: accuracyCategory(accuracyInt),
    location_source: source,
    address: parseFormattedAddress(str(loc, "FormattedAddress")),
    battery_level: battery === null ? null : Math.round(battery),
    cellular_dbm: roundOrNull(dbm, 2),
    cellular_network_type: null, // not in the Tive payload
    cellular_operator: null, // not in the Tive payload
    wifi_access_points: wifi === null ? null : Math.round(wifi),
  };
}

/* ---------------------------------- entry -------------------------------- */

export interface TransformOptions {
  /** IMEI found in the device registry for a payload that omitted DeviceId. */
  resolvedImei?: string | null;
  /** Clock used for future-timestamp checks (injectable for tests). */
  now?: number;
}

const EMPTY_META: ReadingMeta = {
  device_name: null,
  device_imei: null,
  imei_resolved_from_registry: false,
  entity_name: null,
  account_id: null,
  timestamp_ms: null,
  probe_temperature: null,
  battery_estimation: null,
  battery_is_charging: null,
  cellular_signal_strength: null,
  geolocation_source_name: null,
  cell_tower_count: null,
  shipment: null,
};

/**
 * Pure transform: Tive webhook payload -> PAXAFE sensor + location records.
 * Never throws on bad input; every correction or rejection is reported in `issues`.
 */
export function transformTive(raw: unknown, options: TransformOptions = {}): TransformResult {
  const c = new IssueCollector();
  const now = options.now ?? Date.now();

  if (!isObject(raw)) {
    c.error("payload", "INVALID_PAYLOAD", "$", "Payload must be a JSON object");
    return { status: "rejected", sensor: null, location: null, issues: c.issues, meta: { ...EMPTY_META } };
  }

  const { deviceName, imei, resolved } = resolveIdentity(raw, options.resolvedImei, c);
  const ts = resolveTimestamp(raw, now, c);
  const accountId = num(raw, "AccountId", "AccountId", "payload", c);

  const meta: ReadingMeta = {
    device_name: deviceName,
    device_imei: imei,
    imei_resolved_from_registry: resolved,
    entity_name: str(raw, "EntityName"),
    account_id: accountId !== null && Number.isSafeInteger(accountId) ? accountId : null,
    timestamp_ms: ts,
    probe_temperature: null,
    battery_estimation: null,
    battery_is_charging: null,
    cellular_signal_strength: null,
    geolocation_source_name: null,
    cell_tower_count: null,
    shipment: null,
  };

  if (c.hasError("payload") || !deviceName || !imei || ts === null) {
    return { status: "rejected", sensor: null, location: null, issues: c.issues, meta };
  }

  const sensor = buildSensor(raw, deviceName, imei, ts, c);
  const location = buildLocation(raw, deviceName, imei, ts, c);

  // Extra telemetry with no PAXAFE field: persisted alongside the records.
  meta.probe_temperature = roundOrNull(
    temperatureC(obj(raw, "ProbeTemperature", "ProbeTemperature", "sensor", c), "ProbeTemperature", "sensor", c),
    2,
  );
  const battery = isObject(raw.Battery) ? raw.Battery : null;
  meta.battery_estimation = str(battery, "Estimation");
  meta.battery_is_charging = bool(battery, "IsCharging");
  meta.cellular_signal_strength = str(isObject(raw.Cellular) ? raw.Cellular : null, "SignalStrength");
  const loc = isObject(raw.Location) ? raw.Location : null;
  meta.geolocation_source_name = str(loc, "GeolocationSourceName");
  const towers = coerceNumber(loc?.CellTowerUsedCount);
  meta.cell_tower_count = towers.kind === "number" || towers.kind === "coerced" ? Math.round(towers.value) : null;
  meta.shipment = resolveShipment(raw, imei, c);

  return {
    status: location ? "accepted" : "partial",
    sensor,
    location,
    issues: c.issues,
    meta,
  };
}

export { SENSOR_SENTINELS, TEMPERATURE_RANGE_C } from "./common";
