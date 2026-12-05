import { describe, expect, it } from "vitest";
import { parseFormattedAddress } from "@/lib/transform/address";

describe("parseFormattedAddress", () => {
  it("splits a full US address but leaves street null, as the PAXAFE example does", () => {
    expect(parseFormattedAddress("114 Hunts Point Market, Bronx, NY 10474, USA")).toEqual({
      street: null,
      locality: "Bronx",
      state: "NY",
      postal_code: "10474",
      country: "USA",
      full_address: "114 Hunts Point Market, Bronx, NY 10474, USA",
    });
  });

  it("handles city-level US addresses", () => {
    expect(parseFormattedAddress("San Francisco, CA 94102, USA")).toMatchObject({
      street: null,
      locality: "San Francisco",
      state: "CA",
      postal_code: "94102",
      country: "USA",
    });
  });

  it("handles ZIP+4 and multi-part streets", () => {
    expect(parseFormattedAddress("Suite 200, 1 Main St, Austin, TX 78701-1234, USA")).toMatchObject({
      street: null,
      locality: "Austin",
      state: "TX",
      postal_code: "78701-1234",
    });
  });

  it("handles city + country only", () => {
    expect(parseFormattedAddress("London, UK")).toMatchObject({
      locality: "London",
      country: "UK",
      state: null,
      postal_code: null,
    });
  });

  it("handles state without postal code", () => {
    expect(parseFormattedAddress("Bronx, NY, USA")).toMatchObject({ locality: "Bronx", state: "NY", postal_code: null });
  });

  it("handles a postal code without region (e.g. Japan)", () => {
    expect(parseFormattedAddress("Chiyoda City, 100-0001, Japan")).toMatchObject({
      locality: "Chiyoda City",
      postal_code: "100-0001",
      country: "Japan",
      state: null,
    });
  });

  it("does not mistake a short city name for a state", () => {
    expect(parseFormattedAddress("Rio, Brazil")).toMatchObject({ locality: "Rio", state: null });
  });

  it.each([
    ["Bronx, New York 10474, USA", { locality: null, state: null, postal_code: null, country: "USA" }],
    ["Bronx, NY 10474", { locality: "Bronx", state: "NY", postal_code: "10474", country: null }],
    ["Mexico City, CDMX, Mexico", { locality: null, state: null, country: "Mexico" }],
  ])("leaves parts it cannot classify null instead of guessing: %s", (input, expected) => {
    expect(parseFormattedAddress(input)).toMatchObject({ street: null, ...expected });
  });

  it("keeps an unsplittable single token only as full_address", () => {
    expect(parseFormattedAddress("Somewhere")).toEqual({
      street: null,
      locality: null,
      state: null,
      country: null,
      postal_code: null,
      full_address: "Somewhere",
    });
  });

  it("returns null for missing/blank input and normalises whitespace", () => {
    expect(parseFormattedAddress(null)).toBeNull();
    expect(parseFormattedAddress("   ")).toBeNull();
    expect(parseFormattedAddress("  Bronx,   NY 10474 ,USA ")?.full_address).toBe("Bronx, NY 10474 ,USA");
  });
});
