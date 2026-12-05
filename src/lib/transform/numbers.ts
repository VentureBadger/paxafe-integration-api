/**
 * Round half away from zero to `dp` decimal places.
 *
 * Math.round rounds half toward +infinity (Math.round(-562.5) === -562), which
 * would turn Tive's X=-0.5625 into -0.562; the PAXAFE example expects -0.563.
 * Shifting via exponent notation also avoids binary-float artefacts such as
 * 1.005 * 100 === 100.49999999999999.
 */
export function roundHalfAwayFromZero(value: number, dp: number): number {
  if (!Number.isFinite(value)) return value;
  const abs = Math.abs(value);
  let rounded = Number(`${Math.round(Number(`${abs}e${dp}`))}e-${dp}`);
  if (!Number.isFinite(rounded)) {
    // abs was already in exponent notation (e.g. 1e-7); plain scaling is fine there.
    const f = 10 ** dp;
    rounded = Math.round(abs * f) / f;
  }
  const signed = value < 0 ? -rounded : rounded;
  return Object.is(signed, -0) ? 0 : signed;
}

export function roundOrNull(value: number | null, dp: number): number | null {
  return value === null ? null : roundHalfAwayFromZero(value, dp);
}

const NUMERIC_STRING = /^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?\s*$/;

export type Coerced =
  | { kind: "number"; value: number }
  | { kind: "coerced"; value: number }
  | { kind: "absent" }
  | { kind: "invalid"; original: unknown };

/** Accept finite numbers; accept numeric strings (reported); everything else is invalid. */
export function coerceNumber(value: unknown): Coerced {
  if (value === null || value === undefined) return { kind: "absent" };
  if (typeof value === "number") {
    return Number.isFinite(value) ? { kind: "number", value } : { kind: "invalid", original: value };
  }
  if (typeof value === "string" && NUMERIC_STRING.test(value)) {
    return { kind: "coerced", value: Number(value) };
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
