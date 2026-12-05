import { coerceNumber } from "./numbers";
import type { Issue, IssueCode, IssueScope } from "./types";

/**
 * Provider-independent parsing helpers. Every adapter reads untrusted JSON
 * with these, so lenient coercion, sentinel handling and issue reporting
 * behave identically across providers.
 */

/**
 * Raw int16 "no reading" markers. Tive firmware reports a disconnected or
 * faulty probe as int16 min/max, sometimes scaled by 1/100 or 1/10
 * (-32768, 327.67, ...). They are numerically valid, so a range check alone
 * would let 327.67 C through.
 */
export const SENSOR_SENTINELS = new Set([-32768, 32767, -327.68, 327.67, -3276.8, 3276.7, -32767, 327.66]);

/** Physically plausible window: covers cryogenic (LN2 ~ -196 C) through hot-climate ambient. */
export const TEMPERATURE_RANGE_C = { min: -200, max: 100 } as const;

/** Allowed tolerance between the reported Celsius and Fahrenheit values. */
export const UNIT_MISMATCH_TOLERANCE_C = 0.5;


export type Json = Record<string, unknown>;

export function isObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export class IssueCollector {
  readonly issues: Issue[] = [];

  add(severity: Issue["severity"], scope: IssueScope, code: IssueCode, field: string, message: string, value?: unknown) {
    const issue: Issue = { code, severity, scope, field, message };
    if (value !== undefined) issue.value = value;
    this.issues.push(issue);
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
}

/** Read an optional nested object; a wrong type is reported and treated as absent. */
export function obj(parent: Json, key: string, path: string, scope: IssueScope, c: IssueCollector): Json | null {
  const v = parent[key];
  if (v === null || v === undefined) return null;
  if (isObject(v)) return v;
  c.warn(scope, "INVALID_TYPE", path, `${path} should be an object; ignored`, v);
  return null;
}

/** Read an optional number, accepting numeric strings. Invalid values become null. */
export function num(parent: Json | null, key: string, path: string, scope: IssueScope, c: IssueCollector): number | null {
  if (!parent) return null;
  const r = coerceNumber(parent[key]);
  switch (r.kind) {
    case "number":
      return r.value;
    case "coerced":
      c.warn(scope, "NUMERIC_STRING_COERCED", path, `${path} was sent as a string; parsed as a number`, parent[key]);
      return r.value;
    case "absent":
      return null;
    case "invalid":
      c.warn(scope, "INVALID_TYPE", path, `${path} is not a number; dropped`, r.original);
      return null;
  }
}

export function str(parent: Json | null, key: string): string | null {
  if (!parent) return null;
  const v = parent[key];
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t === "" ? null : t;
}

export function bool(parent: Json | null, key: string): boolean | null {
  if (!parent) return null;
  const v = parent[key];
  return typeof v === "boolean" ? v : null;
}

/** null out sentinel and out-of-range values, reporting why. */
export function checkRange(
  value: number | null,
  path: string,
  scope: IssueScope,
  c: IssueCollector,
  range: { min?: number; max?: number },
  opts: { sentinels?: boolean } = {},
): number | null {
  if (value === null) return null;
  if (opts.sentinels && SENSOR_SENTINELS.has(value)) {
    c.warn(scope, "SENSOR_SENTINEL_VALUE", path, `${path}=${value} is a device "no reading" marker; stored as null`, value);
    return null;
  }
  if ((range.min !== undefined && value < range.min) || (range.max !== undefined && value > range.max)) {
    c.warn(
      scope,
      "VALUE_OUT_OF_RANGE",
      path,
      `${path}=${value} is outside [${range.min ?? "-inf"}, ${range.max ?? "inf"}]; stored as null`,
      value,
    );
    return null;
  }
  return value;
}

export function temperatureC(block: Json | null, path: string, scope: IssueScope, c: IssueCollector): number | null {
  if (!block) return null;
  const rawC = num(block, "Celsius", `${path}.Celsius`, scope, c);
  const rawF = num(block, "Fahrenheit", `${path}.Fahrenheit`, scope, c);

  const celsius = checkRange(rawC, `${path}.Celsius`, scope, c, TEMPERATURE_RANGE_C, { sentinels: true });
  if (celsius !== null) {
    if (rawF !== null && !SENSOR_SENTINELS.has(rawF)) {
      const fromF = ((rawF - 32) * 5) / 9;
      if (Math.abs(fromF - celsius) > UNIT_MISMATCH_TOLERANCE_C) {
        c.warn(
          scope,
          "TEMPERATURE_UNIT_MISMATCH",
          path,
          `${path} Celsius (${rawC}) and Fahrenheit (${rawF}) disagree; Celsius kept`,
        );
      }
    }
    return celsius;
  }

  // Celsius missing (not invalid): fall back to Fahrenheit if that is usable.
  if (rawC === null && rawF !== null && !SENSOR_SENTINELS.has(rawF)) {
    const derived = checkRange(((rawF - 32) * 5) / 9, `${path}.Fahrenheit`, scope, c, TEMPERATURE_RANGE_C);
    if (derived !== null) {
      c.warn(scope, "TEMPERATURE_DERIVED_FROM_FAHRENHEIT", path, `${path}.Celsius missing; converted from Fahrenheit`);
    }
    return derived;
  }
  return null;
}

