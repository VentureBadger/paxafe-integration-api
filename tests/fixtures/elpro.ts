/** Builders for the (illustrative) passive-logger upload format; see src/lib/providers/elpro.ts. */
export function elproUpload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    loggerSerial: "EP4F2A91C7",
    loggerName: "Pallet-7",
    shipmentRef: "CL-13686/PHARMA-SHIP/COLD-LOGISTICS",
    battery: 87,
    uploadedAt: "2025-02-10T09:00:00+01:00",
    uploadLocation: { lat: 50.1109, lon: 8.6821, accuracyM: 35, source: "gateway" },
    channels: [
      { id: 1, measurand: "temperature", unit: "°F" },
      { id: 2, measurand: "humidity", unit: "%RH" },
      { id: 3, measurand: "probe_temperature", unit: "°C" },
    ],
    series: {
      start: "2025-02-10T08:00:00+01:00", // 07:00Z
      intervalSeconds: 900,
      values: [
        [41.0, 45.2, 4.9],
        [41.45, 45.0, 5.0],
        [42.8, null, 5.6],
        [41.9, 44.1, 5.2],
        [41.36, 44.0, 5.1], // 08:00Z == uploadedAt
      ],
    },
    ...overrides,
  };
}

export const ELPRO_START_MS = Date.UTC(2025, 1, 10, 7, 0, 0);
