import { coerceNumber } from "./numbers";
import type { AccuracyCategory, Issue, IssueCode, IssueScope } from "./types";

// Firmware reports a missing or faulty probe as int16 min/max, sometimes scaled by 1/10 or 1/100.
// They are numerically valid, so a range check alone would let 327.67 °C through.
export const SENSOR_SENTINELS = new Set([-32768, -32767, 32767, -3276.8, 3276.7, -327.68, 327.67]);

// Low enough for liquid-nitrogen dry shippers (about -196 °C).
export const TEMPERATURE_RANGE_C = { min: -200, max: 100 };
export const HUMIDITY_RANGE = { min: 0, max: 100 };
export const LUX_RANGE = { min: 0, max: 200_000 };
export const BATTERY_RANGE = { min: 0, max: 100 };
export const ACCURACY_RANGE_M = { min: 0, max: 100_000 };
export const UNIT_MISMATCH_TOLERANCE_C = 0.5;

const EARLIEST_VALID_MS = Date.UTC(2010, 0, 1);
const MAX_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;
const ISO_WITH_OFFSET = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;

export type Json = Record<string, unknown>;
type Range = { min: number; max: number };

export function isObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export class IssueCollector {
  readonly issues: Issue[] = [];

  add(severity: Issue["severity"], scope: IssueScope, code: IssueCode, field: string, message: string, value?: unknown) {
    this.issues.push(value === undefined ? { code, severity, scope, field, message } : { code, severity, scope, field, message, value });
  }
  error(scope: IssueScope, code: IssueCode, field: string, message: string, value?: unknown) {
    this.add("error", scope, code, field, message, value);
  }
  warn(scope: IssueScope, code: IssueCode, field: string, message: string, value?: unknown) {
    this.add("warning", scope, code, field, message, value);
  }
  hasError(scope: IssueScope) {
    return this.issues.some((i) => i.severity === "error" && i.scope === scope);
  }
  tagSince(start: number, readingIndex: number) {
    for (const issue of this.issues.slice(start)) issue.reading_index = readingIndex;
  }
}

export function obj(parent: Json | null, key: string, path: string, scope: IssueScope, c: IssueCollector): Json | null {
  const v = parent?.[key];
  if (v === null || v === undefined) return null;
  if (isObject(v)) return v;
  c.warn(scope, "INVALID_TYPE", path, `${path} should be an object; ignored`, v);
  return null;
}

export function toNumber(value: unknown, path: string, scope: IssueScope, c: IssueCollector): number | null {
  const r = coerceNumber(value);
  switch (r.kind) {
    case "number":
      return r.value;
    case "coerced":
      c.warn(scope, "NUMERIC_STRING_COERCED", path, `${path} was sent as a string; parsed as a number`, value);
      return r.value;
    case "absent":
      return null;
    case "invalid":
      c.warn(scope, "INVALID_TYPE", path, `${path} is not a finite number; dropped`, r.original);
      return null;
  }
}

export function num(parent: Json | null, key: string, path: string, scope: IssueScope, c: IssueCollector): number | null {
  return parent ? toNumber(parent[key], path, scope, c) : null;
}

export function str(parent: Json | null, key: string): string | null {
  const v = parent?.[key];
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t === "" ? null : t;
}

export function bool(parent: Json | null, key: string): boolean | null {
  const v = parent?.[key];
  return typeof v === "boolean" ? v : null;
}

export function isSentinel(value: number | null, path: string, scope: IssueScope, c: IssueCollector): boolean {
  if (value === null || !SENSOR_SENTINELS.has(value)) return false;
  c.warn(scope, "SENSOR_SENTINEL_VALUE", path, `${path}=${value} is a device "no reading" marker; stored as null`, value);
  return true;
}

export function inRange(value: number | null, range: Range, path: string, scope: IssueScope, c: IssueCollector): number | null {
  if (value === null) return null;
  if (value >= range.min && value <= range.max) return value;
  c.warn(scope, "VALUE_OUT_OF_RANGE", path, `${path}=${value} is outside [${range.min}, ${range.max}]; stored as null`, value);
  return null;
}

export function measurement(value: number | null, range: Range, path: string, scope: IssueScope, c: IssueCollector): number | null {
  return isSentinel(value, path, scope, c) ? null : inRange(value, range, path, scope, c);
}

export function temperatureC(block: Json | null, path: string, scope: IssueScope, c: IssueCollector): number | null {
  if (!block) return null;
  const rawC = num(block, "Celsius", `${path}.Celsius`, scope, c);
  const rawF = num(block, "Fahrenheit", `${path}.Fahrenheit`, scope, c);
  const celsius = measurement(rawC, TEMPERATURE_RANGE_C, `${path}.Celsius`, scope, c);
  const fahrenheitUsable = rawF !== null && !SENSOR_SENTINELS.has(rawF);
  const fromF = fahrenheitUsable ? ((rawF - 32) * 5) / 9 : null;

  if (celsius !== null) {
    if (fromF !== null && Math.abs(fromF - celsius) > UNIT_MISMATCH_TOLERANCE_C) {
      c.warn(scope, "TEMPERATURE_UNIT_MISMATCH", path, `${path} Celsius (${rawC}) and Fahrenheit (${rawF}) disagree; Celsius kept`);
    }
    return celsius;
  }
  if (rawC !== null || fromF === null) return null;
  const derived = inRange(fromF, TEMPERATURE_RANGE_C, `${path}.Fahrenheit`, scope, c);
  if (derived !== null) {
    c.warn(scope, "TEMPERATURE_DERIVED_FROM_FAHRENHEIT", path, `${path}.Celsius missing; converted from Fahrenheit`);
  }
  return derived;
}

export function validCoordinates(lat: number | null, lon: number | null, path: string, c: IssueCollector): boolean {
  if (lat === null || lon === null) {
    c.error("location", "MISSING_LOCATION", path, "Latitude and longitude are required; no location record produced");
    return false;
  }
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    c.error("location", "INVALID_COORDINATES", path, `Coordinates (${lat}, ${lon}) are out of range; no location record produced`, {
      latitude: lat,
      longitude: lon,
    });
    return false;
  }
  if (lat === 0 && lon === 0) {
    c.error("location", "NULL_ISLAND_COORDINATES", path, "Coordinates (0, 0) indicate a failed fix; no location record produced");
    return false;
  }
  return true;
}

export function plausibleTime(ms: number, now: number, path: string, scope: IssueScope, c: IssueCollector): boolean {
  if (ms < EARLIEST_VALID_MS) {
    c.error(scope, "TIMESTAMP_TOO_OLD", path, `${new Date(ms).toISOString()} predates 2010`, ms);
    return false;
  }
  if (ms > now + MAX_FUTURE_SKEW_MS) {
    c.error(scope, "TIMESTAMP_IN_FUTURE", path, `${new Date(ms).toISOString()} is more than 24h in the future`, ms);
    return false;
  }
  return true;
}

export function parseIsoWithOffset(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const m = value.trim().match(ISO_WITH_OFFSET);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map((part) => Number(part ?? 0));
  const calendar = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  const realDate = calendar.getUTCMonth() === mo - 1 && calendar.getUTCDate() === d && h < 24 && mi < 60 && s < 60;
  const ms = Date.parse(value.trim());
  return realDate && Number.isFinite(ms) ? ms : null;
}

export function accuracyCategory(meters: number | null): AccuracyCategory | null {
  if (meters === null) return null;
  if (meters <= 100) return "High";
  if (meters <= 1000) return "Medium";
  return "Low";
}
