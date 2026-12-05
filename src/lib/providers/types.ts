import type { Issue, PxDeviceType, PxLocation, PxProvider, PxSensor, ShipmentInfo } from "../transform/types";

// Adapters must be pure (no I/O, time only from ctx.now) and never throw; database lookups go through identityLookup.
export interface ProviderAdapter {
  slug: string;
  provider: PxProvider;
  deviceType: PxDeviceType;
  transformVersion: string;
  description: string;
  identityLookup?(raw: unknown): string | null;
  transform(raw: unknown, ctx: AdapterContext): AdapterResult;
}

export interface AdapterContext {
  now: number;
  resolvedHardwareId: string | null;
}

export interface DeviceIdentity {
  device_id: string | null;
  hardware_id: string | null;
  entity_name: string | null;
  account_id: number | null;
}

export interface NormalizedReading {
  index: number;
  timestamp: number;
  sensor: PxSensor | null;
  location: PxLocation | null;
  probe_temperature: number | null;
  extras: Record<string, unknown>;
}

export interface AdapterResult {
  status: "accepted" | "partial" | "rejected";
  device: DeviceIdentity;
  shipment: ShipmentInfo | null;
  readings: NormalizedReading[];
  issues: Issue[];
}

export const NO_DEVICE: DeviceIdentity = { device_id: null, hardware_id: null, entity_name: null, account_id: null };
