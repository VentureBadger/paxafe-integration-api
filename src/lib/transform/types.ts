/**
 * Output contract types, mirroring src/contracts/px-*.json.
 * The JSON schemas remain the source of truth: every record is validated
 * against them at runtime (see contract.ts) before it is persisted.
 */

/** Enumerations from px-sensor-schema.json / px-location-schema.json. */
export const PX_PROVIDERS = ["Paxafe", "Tive", "TagnTrac", "Others", "Elpro", "kn", "peli", "tempmate"] as const;
export type PxProvider = (typeof PX_PROVIDERS)[number];
export type PxDeviceType = "Passive" | "Active" | "ELD" | "AIS" | "ADS";

/** Tive constants (kept here for the Tive transform). */
export const PROVIDER = "Tive" as const;
export const DEVICE_TYPE = "Active" as const;

export interface PxAccelerometer {
  x: number | null;
  y: number | null;
  z: number | null;
  magnitude: number | null;
}

export interface PxSensor {
  device_id: string;
  device_imei: string;
  timestamp: number;
  provider: PxProvider;
  type: PxDeviceType;
  temperature: number | null;
  humidity: number | null;
  light_level: number | null;
  accelerometer: PxAccelerometer | null;
  tilt: null;
  box_open: boolean | null;
}

export interface PxAddress {
  street: string | null;
  locality: string | null;
  state: string | null;
  country: string | null;
  postal_code: string | null;
  full_address: string | null;
}

export type AccuracyCategory = "High" | "Medium" | "Low";

export interface PxLocation {
  device_id: string;
  device_imei: string;
  timestamp: number;
  provider: PxProvider;
  type: PxDeviceType;
  latitude: number;
  longitude: number;
  altitude: number | null;
  location_accuracy: number | null;
  location_accuracy_category: AccuracyCategory | null;
  location_source: string | null;
  address: PxAddress | null;
  battery_level: number | null;
  cellular_dbm: number | null;
  cellular_network_type: string | null;
  cellular_operator: string | null;
  wifi_access_points: number | null;
}

/**
 * Issues are reported, never thrown. "scope" says what an error invalidates:
 *   payload  -> nothing can be stored (event is rejected, raw payload kept for audit)
 *   sensor   -> the sensor record is dropped
 *   location -> the location record is dropped
 * Warnings never drop a record; they describe a correction or a suspicious value.
 */
export type IssueSeverity = "error" | "warning";
export type IssueScope = "payload" | "sensor" | "location";

export type IssueCode =
  | "INVALID_PAYLOAD"
  | "MISSING_DEVICE_NAME"
  | "MISSING_DEVICE_IMEI"
  | "INVALID_DEVICE_IMEI"
  | "DEVICE_IMEI_RESOLVED"
  | "DEVICE_IMEI_COERCED"
  | "MISSING_TIMESTAMP"
  | "INVALID_TIMESTAMP"
  | "TIMESTAMP_UNIT_NORMALIZED"
  | "TIMESTAMP_FROM_UTC_STRING"
  | "TIMESTAMP_MISMATCH"
  | "TIMESTAMP_IN_FUTURE"
  | "TIMESTAMP_TOO_OLD"
  | "NUMERIC_STRING_COERCED"
  | "INVALID_TYPE"
  | "SENSOR_SENTINEL_VALUE"
  | "VALUE_OUT_OF_RANGE"
  | "TEMPERATURE_DERIVED_FROM_FAHRENHEIT"
  | "TEMPERATURE_UNIT_MISMATCH"
  | "MISSING_TEMPERATURE"
  | "MISSING_LOCATION"
  | "INVALID_COORDINATES"
  | "NULL_ISLAND_COORDINATES"
  | "UNKNOWN_LOCATION_METHOD"
  | "SHIPMENT_DEVICE_MISMATCH"
  | "IMPLAUSIBLE_MOVEMENT"
  | "READING_ALREADY_EXISTS"
  | "CONTRACT_VIOLATION"
  | "INVALID_SERIES"
  | "UNKNOWN_CHANNEL";

export interface Issue {
  code: IssueCode;
  severity: IssueSeverity;
  scope: IssueScope;
  field: string;
  message: string;
  value?: unknown;
  /** For providers that send several readings per delivery: which one this is about. */
  reading_index?: number;
}

export interface ShipmentInfo {
  shipment_id: string;
  public_shipment_id: string | null;
  description: string | null;
  carrier: string | null;
  ship_from: { latitude: number | null; longitude: number | null; address: string | null } | null;
  ship_to: { latitude: number | null; longitude: number | null; address: string | null } | null;
}

/** Data we keep that has no slot in the PAXAFE contract, but is worth persisting. */
export interface ReadingMeta {
  device_name: string | null;
  device_imei: string | null;
  imei_resolved_from_registry: boolean;
  entity_name: string | null;
  account_id: number | null;
  timestamp_ms: number | null;
  probe_temperature: number | null;
  battery_estimation: string | null;
  battery_is_charging: boolean | null;
  cellular_signal_strength: string | null;
  geolocation_source_name: string | null;
  cell_tower_count: number | null;
  shipment: ShipmentInfo | null;
}

export type TransformStatus = "accepted" | "partial" | "rejected";

export interface TransformResult {
  status: TransformStatus;
  sensor: PxSensor | null;
  location: PxLocation | null;
  issues: Issue[];
  meta: ReadingMeta;
}
