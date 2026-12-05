export function roundHalfAwayFromZero(value: number, dp: number): number {
  if (!Number.isFinite(value)) return value;
  const abs = Math.abs(value);
  // Shifting through exponent notation avoids float artefacts (1.005 * 100 = 100.49999…) and
  // rounds -0.5625 to -0.563 as the PAXAFE example expects, where Math.round would give -0.562.
  let rounded = Number(`${Math.round(Number(`${abs}e${dp}`))}e-${dp}`);
  if (!Number.isFinite(rounded)) rounded = Math.round(abs * 10 ** dp) / 10 ** dp;
  const signed = value < 0 ? -rounded : rounded;
  return Object.is(signed, -0) ? 0 : signed;
}

export function roundOrNull(value: number | null, dp: number): number | null {
  return value === null ? null : roundHalfAwayFromZero(value, dp);
}

const NUMERIC_STRING = /^\s*[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?\s*$/;
const MAX_NUMERIC_STRING_LENGTH = 64;

export type Coerced =
  | { kind: "number"; value: number }
  | { kind: "coerced"; value: number }
  | { kind: "absent" }
  | { kind: "invalid"; original: unknown };

export function coerceNumber(value: unknown): Coerced {
  if (value === null || value === undefined) return { kind: "absent" };
  if (typeof value === "number") {
    return Number.isFinite(value) ? { kind: "number", value } : { kind: "invalid", original: value };
  }
  if (typeof value === "string" && value.length <= MAX_NUMERIC_STRING_LENGTH && NUMERIC_STRING.test(value)) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return { kind: "coerced", value: parsed };
  }
  return { kind: "invalid", original: value };
}

const EARTH_RADIUS_KM = 6371.0088;

export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(a)));
}
