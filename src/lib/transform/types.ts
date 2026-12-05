export const PX_PROVIDERS = ["Paxafe", "Tive", "TagnTrac", "Others", "Elpro", "kn", "peli", "tempmate"] as const;
export type PxProvider = (typeof PX_PROVIDERS)[number];
export type PxDeviceType = "Passive" | "Active" | "ELD" | "AIS" | "ADS";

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

// An error drops what its scope covers (the whole delivery, or one record); a warning drops nothing.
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
  | "UNSTORABLE_VALUE"
  | "INVALID_SERIES"
  | "UNKNOWN_CHANNEL";

export interface Issue {
  code: IssueCode;
  severity: IssueSeverity;
  scope: IssueScope;
  field: string;
  message: string;
  value?: unknown;
  reading_index?: number;
}

export interface ShipmentEndpoint {
  latitude: number | null;
  longitude: number | null;
  address: string | null;
}

export interface ShipmentInfo {
  shipment_id: string;
  public_shipment_id: string | null;
  description: string | null;
  carrier: string | null;
  ship_from: ShipmentEndpoint | null;
  ship_to: ShipmentEndpoint | null;
}
