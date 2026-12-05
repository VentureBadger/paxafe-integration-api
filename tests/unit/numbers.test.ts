import { describe, expect, it } from "vitest";
import { coerceNumber, haversineKm, roundHalfAwayFromZero } from "@/lib/transform/numbers";

describe("roundHalfAwayFromZero", () => {
  it.each([
    [-0.5625, 3, -0.563], // Math.round would give -0.562; PAXAFE example expects -0.563
    [-0.4375, 3, -0.438],
    [0.6875, 3, 0.688],
    [0.9901862198596787, 3, 0.99],
    [10.078125, 2, 10.08],
    [4.625, 2, 4.63],
    [6.125, 2, 6.13],
    [1.005, 2, 1.01], // naive x*100 rounding gives 1.00
    [38.70000076293945, 1, 38.7],
    [-100, 2, -100],
    [0, 3, 0],
  ])("round(%d, %d) = %d", (value, dp, expected) => {
    expect(roundHalfAwayFromZero(value, dp)).toBe(expected);
  });

  it("never returns negative zero", () => {
    expect(Object.is(roundHalfAwayFromZero(-0.0001, 2), 0)).toBe(true);
  });

  it("handles values already in exponent notation", () => {
    expect(roundHalfAwayFromZero(1e-7, 3)).toBe(0);
    expect(roundHalfAwayFromZero(1.5e21, 2)).toBe(1.5e21);
  });
});

describe("coerceNumber", () => {
  it("passes finite numbers through", () => expect(coerceNumber(-18.5)).toEqual({ kind: "number", value: -18.5 }));
  it("parses numeric strings", () => {
    expect(coerceNumber("10.5")).toEqual({ kind: "coerced", value: 10.5 });
    expect(coerceNumber(" -100 ")).toEqual({ kind: "coerced", value: -100 });
    expect(coerceNumber("1e3")).toEqual({ kind: "coerced", value: 1000 });
  });
  it("treats null/undefined as absent", () => {
    expect(coerceNumber(null)).toEqual({ kind: "absent" });
    expect(coerceNumber(undefined)).toEqual({ kind: "absent" });
  });
  it.each([["abc"], [""], ["10,5"], [true], [{}], [Number.NaN], [Number.POSITIVE_INFINITY]])("rejects %s", (v) => {
    expect(coerceNumber(v).kind).toBe("invalid");
  });
});

describe("haversineKm", () => {
  it("San Francisco -> Richmond VA is ~3,900 km", () => {
    expect(haversineKm(37.7749, -122.4194, 37.5407, -77.436)).toBeCloseTo(3925, -2);
  });
  it("is zero for identical points", () => expect(haversineKm(40, -73, 40, -73)).toBe(0));
});
