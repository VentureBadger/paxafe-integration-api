import type { Issue, PxDeviceType, PxLocation, PxProvider, PxSensor, ShipmentInfo } from "../transform/types";

/**
 * A provider adapter turns one delivery from a tracking vendor into PAXAFE
 * records. It owns only the vendor-specific part: parsing, mapping and
 * vendor-specific validation. Everything else is shared by all providers:
 * auth, raw-event audit log, replay dedupe, contract enforcement, device
 * registry, persistence, movement checks and reprocessing.
 *
 * Adapters must be pure: no I/O, no clock (use ctx.now), never throw on bad
 * input. Anything that needs the database (e.g. resolving a device by name)
 * is requested through `identityLookup` and the answer is passed back in.
 *
 * Onboarding a new vendor = one file implementing this interface, plus an
 * entry in providers/index.ts. See README "Adding a provider".
 */
export interface ProviderAdapter {
  /** URL slug: POST /api/webhook/{slug}. Lower-case. */
  slug: string;
  /** Value written to PAXAFE `provider` (must be in the PAXAFE enum). */
  provider: PxProvider;
  /** Default PAXAFE `type` for this vendor's devices. */
  deviceType: PxDeviceType;
  /**
   * Bump whenever the mapping changes. Stored on every event and reading,
   * so stale rows can be found and regenerated with `npm run reprocess`.
   */
  transformVersion: string;
  /** Human description shown in docs / the index page. */
  description: string;
  /**
   * If the payload lacks a hardware id but carries a device name, return the
   * name so the pipeline can look it up in the device registry. Optional.
   */
  identityLookup?(raw: unknown): string | null;
  /** The mapping itself. */
  transform(raw: unknown, ctx: AdapterContext): AdapterResult;
}

export interface AdapterContext {
  now: number;
  /** Hardware id found in the registry for the name returned by identityLookup, if unique. */
  resolvedHardwareId: string | null;
}

export interface DeviceIdentity {
  /** PAXAFE device_id (human-facing name). */
  device_id: string | null;
  /** PAXAFE device_imei (IMEI or other unique hardware id). */
  hardware_id: string | null;
  resolved_from_registry: boolean;
  entity_name: string | null;
  account_id: number | null;
}

export interface NormalizedReading {
  /** Epoch ms; equals sensor.timestamp / location.timestamp. */
  timestamp: number;
  sensor: PxSensor | null;
  location: PxLocation | null;
  /** Provider telemetry with no PAXAFE field (persisted in sensor_readings.extras). */
  extras: Record<string, unknown>;
  /** Secondary/product probe temperature, °C (no PAXAFE field; own column). */
  probe_temperature: number | null;
}

export interface AdapterResult {
  /** rejected = nothing usable; partial = some record(s) dropped. */
  status: "accepted" | "partial" | "rejected";
  device: DeviceIdentity;
  shipment: ShipmentInfo | null;
  readings: NormalizedReading[];
  issues: Issue[];
}
