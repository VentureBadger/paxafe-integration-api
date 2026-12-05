import { deviceNameNeedingImeiLookup, transformTive } from "../transform/tive";
import type { AdapterResult, ProviderAdapter } from "./types";

/**
 * Tive: real-time cellular trackers. One webhook = one reading carrying both
 * sensor and location data. Mapping lives in transform/tive.ts.
 */
export const tiveAdapter: ProviderAdapter = {
  slug: "tive",
  provider: "Tive",
  deviceType: "Active",
  transformVersion: "tive@1",
  description: "Tive real-time trackers: one reading (sensor + location) per webhook",

  identityLookup: deviceNameNeedingImeiLookup,

  transform(raw, ctx): AdapterResult {
    const r = transformTive(raw, { now: ctx.now, resolvedImei: ctx.resolvedHardwareId });
    const m = r.meta;
    const timestamp = r.sensor?.timestamp ?? r.location?.timestamp;
    return {
      status: r.status,
      device: {
        device_id: m.device_name,
        hardware_id: m.device_imei,
        resolved_from_registry: m.imei_resolved_from_registry,
        entity_name: m.entity_name,
        account_id: m.account_id,
      },
      shipment: m.shipment,
      readings:
        r.status === "rejected" || timestamp === undefined
          ? []
          : [
              {
                timestamp,
                sensor: r.sensor,
                location: r.location,
                probe_temperature: m.probe_temperature,
                extras: Object.fromEntries(
                  Object.entries({
                    battery_estimation: m.battery_estimation,
                    battery_is_charging: m.battery_is_charging,
                    cellular_signal_strength: m.cellular_signal_strength,
                    geolocation_source_name: m.geolocation_source_name,
                    cell_tower_count: m.cell_tower_count,
                  }).filter(([, v]) => v !== null),
                ),
              },
            ],
      issues: r.issues,
    };
  },
};
