import { parseFormattedAddress } from "../transform/address";
import {
  ACCURACY_RANGE_M,
  accuracyCategory,
  BATTERY_RANGE,
  bool,
  HUMIDITY_RANGE,
  inRange,
  IssueCollector,
  isObject,
  LUX_RANGE,
  measurement,
  num,
  obj,
  parseIsoWithOffset,
  plausibleTime,
  str,
  temperatureC,
  validCoordinates,
  type Json,
} from "../transform/common";
import { coerceNumber, roundOrNull } from "../transform/numbers";
import type { PxAccelerometer, PxLocation, PxSensor, ShipmentEndpoint, ShipmentInfo } from "../transform/types";
import { NO_DEVICE, type AdapterContext, type AdapterResult, type ProviderAdapter } from "./types";

const PROVIDER = "Tive";
const DEVICE_TYPE = "Active";

// Below 1e11 an epoch is in seconds (1e11 ms is 1973), above 1e14 in microseconds (1e14 ms is year 5138).
const SECONDS_THRESHOLD = 1e11;
const MICROS_THRESHOLD = 1e14;
const UTC_MISMATCH_TOLERANCE_MS = 1000;

const ACCEL_AXIS_RANGE_G = { min: -16, max: 16 };
const ACCEL_MAGNITUDE_RANGE_G = { min: 0, max: 28 };
const CELLULAR_DBM_RANGE = { min: -150, max: -20 };
const WIFI_COUNT_RANGE = { min: 0, max: 1000 };

const LOCATION_SOURCES: Record<string, string> = { gps: "GPS", wifi: "WiFi", cell: "Cellular" };
const IMEI_PATTERN = /^[0-9]{15}$/;

function hasDeviceId(raw: Json) {
  return raw.DeviceId !== undefined && raw.DeviceId !== null && raw.DeviceId !== "";
}

export function deviceNameNeedingImeiLookup(raw: unknown): string | null {
  return isObject(raw) && !hasDeviceId(raw) ? str(raw, "DeviceName") : null;
}

function resolveImei(raw: Json, deviceName: string | null, resolvedImei: string | null, c: IssueCollector): string | null {
  const rawId = raw.DeviceId;
  if (!hasDeviceId(raw)) {
    if (resolvedImei) {
      c.warn("payload", "DEVICE_IMEI_RESOLVED", "DeviceId", `DeviceId missing; resolved to ${resolvedImei} from previously seen DeviceName "${deviceName}"`);
      return resolvedImei;
    }
    c.error(
      "payload",
      "MISSING_DEVICE_IMEI",
      "DeviceId",
      deviceName ? `DeviceId missing and DeviceName "${deviceName}" is not linked to a known IMEI` : "DeviceId missing",
    );
    return null;
  }

  let imei: string | null = null;
  if (typeof rawId === "number" && Number.isSafeInteger(rawId)) {
    imei = String(rawId);
    c.warn("payload", "DEVICE_IMEI_COERCED", "DeviceId", "DeviceId was sent as a number; converted to string", rawId);
  } else if (typeof rawId === "string") {
    imei = rawId.trim();
  }
  if (imei !== null && IMEI_PATTERN.test(imei)) return imei;
  c.error("payload", "INVALID_DEVICE_IMEI", "DeviceId", "DeviceId must be a 15-digit IMEI", rawId);
  return null;
}

function epochToMs(raw: Json, c: IssueCollector): number | null {
  const epoch = num(raw, "EntryTimeEpoch", "EntryTimeEpoch", "payload", c);
  if (epoch === null) return null;
  if (!Number.isInteger(epoch) || epoch < 0) {
    c.error("payload", "INVALID_TIMESTAMP", "EntryTimeEpoch", "EntryTimeEpoch must be a non-negative integer", epoch);
    return null;
  }
  const unit = epoch < SECONDS_THRESHOLD ? "seconds" : epoch >= MICROS_THRESHOLD ? "microseconds" : null;
  if (unit) {
    c.warn("payload", "TIMESTAMP_UNIT_NORMALIZED", "EntryTimeEpoch", `EntryTimeEpoch ${epoch} looks like ${unit}; converted to milliseconds`, epoch);
  }
  return unit === "seconds" ? epoch * 1000 : unit === "microseconds" ? Math.floor(epoch / 1000) : epoch;
}

function resolveTimestamp(raw: Json, now: number, c: IssueCollector): number | null {
  const fromEpoch = epochToMs(raw, c);
  const utcStr = str(raw, "EntryTimeUtc");
  const fromUtc = parseIsoWithOffset(utcStr);
  if (utcStr !== null && fromUtc === null) {
    c.warn("payload", "INVALID_TIMESTAMP", "EntryTimeUtc", "EntryTimeUtc is not an ISO-8601 time with Z or an offset; ignored", utcStr);
  }
  if (c.hasError("payload")) return null;

  let ts = fromEpoch;
  if (ts === null && fromUtc !== null) {
    ts = fromUtc;
    c.warn("payload", "TIMESTAMP_FROM_UTC_STRING", "EntryTimeUtc", "EntryTimeEpoch missing; used EntryTimeUtc");
  } else if (ts !== null && fromUtc !== null && Math.abs(ts - fromUtc) > UTC_MISMATCH_TOLERANCE_MS) {
    const diffMs = ts - fromUtc;
    const hint = diffMs % (15 * 60_000) === 0 ? ` (exactly ${diffMs / 3_600_000}h: EntryTimeUtc looks like local time labelled as UTC)` : "";
    c.warn(
      "payload",
      "TIMESTAMP_MISMATCH",
      "EntryTimeUtc",
      `EntryTimeEpoch (${new Date(ts).toISOString()}) and EntryTimeUtc (${utcStr}) disagree${hint}; EntryTimeEpoch kept`,
      { diff_ms: diffMs },
    );
  }

  if (ts === null) {
    c.error("payload", "MISSING_TIMESTAMP", "EntryTimeEpoch", "EntryTimeEpoch (or a valid EntryTimeUtc) is required");
    return null;
  }
  return plausibleTime(ts, now, "EntryTimeEpoch", "payload", c) ? ts : null;
}

function endpoint(ship: Json | null, key: string, c: IssueCollector): ShipmentEndpoint | null {
  const path = `Shipment.${key}`;
  const block = obj(ship, key, path, "location", c);
  if (!block) return null;
  return {
    latitude: num(block, "Latitude", `${path}.Latitude`, "location", c),
    longitude: num(block, "Longitude", `${path}.Longitude`, "location", c),
    address: str(block, "FormattedAddress"),
  };
}

function shipmentOf(raw: Json, imei: string, c: IssueCollector): ShipmentInfo | null {
  const ship = obj(raw, "Shipment", "Shipment", "location", c);
  const id = str(raw, "ShipmentId") ?? str(ship, "Id");
  if (!id) return null;

  const shipDevice = str(ship, "DeviceId");
  if (shipDevice && shipDevice !== imei) {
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
    ship_from: endpoint(ship, "ShipFrom", c),
    ship_to: endpoint(ship, "ShipTo", c),
  };
}

function accelerometerOf(raw: Json, c: IssueCollector): PxAccelerometer | null {
  const block = obj(raw, "Accelerometer", "Accelerometer", "sensor", c);
  if (!block) return null;
  const axis = (key: string) =>
    roundOrNull(measurement(num(block, key, `Accelerometer.${key}`, "sensor", c), ACCEL_AXIS_RANGE_G, `Accelerometer.${key}`, "sensor", c), 3);
  const accel = {
    x: axis("X"),
    y: axis("Y"),
    z: axis("Z"),
    magnitude: roundOrNull(measurement(num(block, "G", "Accelerometer.G", "sensor", c), ACCEL_MAGNITUDE_RANGE_G, "Accelerometer.G", "sensor", c), 3),
  };
  return Object.values(accel).every((v) => v === null) ? null : accel;
}

function sensorOf(raw: Json, deviceId: string, imei: string, ts: number, c: IssueCollector): PxSensor {
  const tempBlock = obj(raw, "Temperature", "Temperature", "sensor", c);
  if (!tempBlock) c.warn("sensor", "MISSING_TEMPERATURE", "Temperature", "Temperature block missing; temperature is null");
  const humidity = num(obj(raw, "Humidity", "Humidity", "sensor", c), "Percentage", "Humidity.Percentage", "sensor", c);
  const lux = num(obj(raw, "Light", "Light", "sensor", c), "Lux", "Light.Lux", "sensor", c);

  return {
    device_id: deviceId,
    device_imei: imei,
    timestamp: ts,
    provider: PROVIDER,
    type: DEVICE_TYPE,
    temperature: roundOrNull(temperatureC(tempBlock, "Temperature", "sensor", c), 2),
    humidity: roundOrNull(measurement(humidity, HUMIDITY_RANGE, "Humidity.Percentage", "sensor", c), 1),
    light_level: roundOrNull(measurement(lux, LUX_RANGE, "Light.Lux", "sensor", c), 1),
    accelerometer: accelerometerOf(raw, c),
    tilt: null,
    box_open: null,
  };
}

function accuracyMeters(loc: Json, c: IssueCollector): number | null {
  const acc = obj(loc, "Accuracy", "Location.Accuracy", "location", c);
  const meters = num(acc, "Meters", "Location.Accuracy.Meters", "location", c);
  const km = meters === null ? num(acc, "Kilometers", "Location.Accuracy.Kilometers", "location", c) : null;
  const miles = meters === null && km === null ? num(acc, "Miles", "Location.Accuracy.Miles", "location", c) : null;
  const value = meters ?? (km !== null ? km * 1000 : miles !== null ? miles * 1609.344 : null);
  const valid = inRange(value, ACCURACY_RANGE_M, "Location.Accuracy.Meters", "location", c);
  return valid === null ? null : Math.round(valid);
}

function locationSource(loc: Json, c: IssueCollector): string | null {
  const method = str(loc, "LocationMethod");
  if (!method) return null;
  const known = LOCATION_SOURCES[method.toLowerCase()];
  if (!known) c.warn("location", "UNKNOWN_LOCATION_METHOD", "Location.LocationMethod", `Unknown LocationMethod "${method}"; passed through`);
  return known ?? method;
}

function locationOf(raw: Json, deviceId: string, imei: string, ts: number, c: IssueCollector): PxLocation | null {
  const loc = obj(raw, "Location", "Location", "location", c);
  if (!loc) {
    c.error("location", "MISSING_LOCATION", "Location", "Location block missing; no location record produced");
    return null;
  }
  const lat = num(loc, "Latitude", "Location.Latitude", "location", c);
  const lon = num(loc, "Longitude", "Location.Longitude", "location", c);
  if (!validCoordinates(lat, lon, "Location", c)) return null;

  const accuracy = accuracyMeters(loc, c);
  const battery = inRange(num(obj(raw, "Battery", "Battery", "location", c), "Percentage", "Battery.Percentage", "location", c), BATTERY_RANGE, "Battery.Percentage", "location", c);
  const dbm = inRange(num(obj(raw, "Cellular", "Cellular", "location", c), "Dbm", "Cellular.Dbm", "location", c), CELLULAR_DBM_RANGE, "Cellular.Dbm", "location", c);
  const wifi = inRange(num(loc, "WifiAccessPointUsedCount", "Location.WifiAccessPointUsedCount", "location", c), WIFI_COUNT_RANGE, "Location.WifiAccessPointUsedCount", "location", c);

  return {
    device_id: deviceId,
    device_imei: imei,
    timestamp: ts,
    provider: PROVIDER,
    type: DEVICE_TYPE,
    latitude: lat!,
    longitude: lon!,
    altitude: null,
    location_accuracy: accuracy,
    location_accuracy_category: accuracyCategory(accuracy),
    location_source: locationSource(loc, c),
    address: parseFormattedAddress(str(loc, "FormattedAddress")),
    battery_level: battery === null ? null : Math.round(battery),
    cellular_dbm: roundOrNull(dbm, 2),
    cellular_network_type: null,
    cellular_operator: null,
    wifi_access_points: wifi === null ? null : Math.round(wifi),
  };
}

function extrasOf(raw: Json) {
  const battery = isObject(raw.Battery) ? raw.Battery : null;
  const loc = isObject(raw.Location) ? raw.Location : null;
  const towers = coerceNumber(loc?.CellTowerUsedCount);
  return {
    battery_estimation: str(battery, "Estimation") ?? undefined,
    battery_is_charging: bool(battery, "IsCharging") ?? undefined,
    cellular_signal_strength: str(isObject(raw.Cellular) ? raw.Cellular : null, "SignalStrength") ?? undefined,
    geolocation_source_name: str(loc, "GeolocationSourceName") ?? undefined,
    cell_tower_count: "value" in towers ? Math.round(towers.value) : undefined,
  };
}

export function transformTive(raw: unknown, ctx: AdapterContext): AdapterResult {
  const c = new IssueCollector();
  const rejected = (device = NO_DEVICE): AdapterResult => ({ status: "rejected", device, shipment: null, readings: [], issues: c.issues });

  if (!isObject(raw)) {
    c.error("payload", "INVALID_PAYLOAD", "$", "Payload must be a JSON object");
    return rejected();
  }

  const deviceName = str(raw, "DeviceName");
  if (!deviceName) c.error("payload", "MISSING_DEVICE_NAME", "DeviceName", "DeviceName is required (it becomes device_id)");
  const imei = resolveImei(raw, deviceName, ctx.resolvedHardwareId, c);
  const ts = resolveTimestamp(raw, ctx.now, c);
  const accountId = num(raw, "AccountId", "AccountId", "payload", c);
  const device = {
    device_id: deviceName,
    hardware_id: imei,
    entity_name: str(raw, "EntityName"),
    account_id: accountId !== null && Number.isSafeInteger(accountId) ? accountId : null,
  };
  if (!deviceName || !imei || ts === null || c.hasError("payload")) return rejected(device);

  const sensor = sensorOf(raw, deviceName, imei, ts, c);
  const location = locationOf(raw, deviceName, imei, ts, c);
  const probe = temperatureC(obj(raw, "ProbeTemperature", "ProbeTemperature", "sensor", c), "ProbeTemperature", "sensor", c);

  return {
    status: location ? "accepted" : "partial",
    device,
    shipment: shipmentOf(raw, imei, c),
    readings: [{ index: 0, timestamp: ts, sensor, location, probe_temperature: roundOrNull(probe, 2), extras: extrasOf(raw) }],
    issues: c.issues,
  };
}

export const tiveAdapter: ProviderAdapter = {
  slug: "tive",
  provider: PROVIDER,
  deviceType: DEVICE_TYPE,
  transformVersion: "tive@2",
  description: "Tive real-time trackers: one reading (sensor + location) per webhook",
  identityLookup: deviceNameNeedingImeiLookup,
  transform: transformTive,
};
