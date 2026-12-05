import { describe, expect, it } from "vitest";
import { enforceContract } from "@/lib/ingest";
import { ADAPTERS } from "@/lib/providers";
import { validateContract } from "@/lib/transform/contract";
import { PX_PROVIDERS } from "@/lib/transform/types";
import { elproUpload } from "../fixtures/elpro";
import samples from "../fixtures/sample-tive-payloads.json";

/**
 * Every adapter must pass this suite. Onboarding a provider = implement the
 * adapter, register it, and add its fixtures here.
 */
const FIXTURES: Record<string, unknown[]> = {
  tive: samples.payloads.map((p) => p.payload),
  elpro: [
    elproUpload(),
    elproUpload({ uploadLocation: null }),
    elproUpload({ loggerName: undefined }),
    elproUpload({ series: { start: "2025-02-10T08:00:00Z", intervalSeconds: 60, values: [[40, 50, 4], [40, 50]] } }),
  ],
};

// Junk every adapter must survive without throwing.
const JUNK: unknown[] = [
  null, undefined, 0, "", "x", true, [], {}, [{}], { a: { b: { c: [] } } },
  { DeviceId: {}, DeviceName: [], EntryTimeEpoch: "NaN", Location: "here" },
  { loggerSerial: 12345678, channels: [null, 1, "x"], series: { values: [[{}], null] } },
  { Temperature: { Celsius: { nested: true } }, Location: { Latitude: [], Longitude: {} } },
];

const NOW = Date.UTC(2026, 0, 1);

describe.each(ADAPTERS.map((a) => [a.slug, a] as const))("adapter %s", (slug, adapter) => {
  it("is registered with a valid PAXAFE provider, a lower-case slug and a versioned transform", () => {
    expect(PX_PROVIDERS).toContain(adapter.provider);
    expect(adapter.slug).toMatch(/^[a-z0-9-]+$/);
    expect(adapter.transformVersion).toMatch(new RegExp(`^${slug}@\\d+$`));
    expect(FIXTURES[slug]?.length, `add fixtures for ${slug}`).toBeGreaterThan(0);
  });

  it("produces only contract-valid records stamped with its own provider and type", () => {
    for (const raw of FIXTURES[slug]) {
      const result = adapter.transform(raw, { now: NOW, resolvedHardwareId: null });
      expect(enforceContract(adapter, result).issues.filter((i) => i.code === "CONTRACT_VIOLATION")).toEqual([]);
      for (const r of result.readings) {
        for (const [kind, rec] of [["sensor", r.sensor], ["location", r.location]] as const) {
          if (!rec) continue;
          expect(validateContract(kind, rec).errors).toEqual([]);
          expect(rec.provider).toBe(adapter.provider);
          expect(rec.type).toBe(adapter.deviceType);
          expect(rec.timestamp).toBe(r.timestamp);
          expect(rec.device_imei).toBe(result.device.hardware_id);
        }
        expect(r.sensor ?? r.location).not.toBeNull();
      }
    }
  });

  it("is consistent: rejected <=> no readings, and errors explain every rejection", () => {
    for (const raw of [...FIXTURES[slug], ...JUNK]) {
      const result = adapter.transform(raw, { now: NOW, resolvedHardwareId: null });
      expect(result.status === "rejected").toBe(result.readings.length === 0);
      if (result.status === "rejected") expect(result.issues.some((i) => i.severity === "error")).toBe(true);
    }
  });

  it("never throws on junk input", () => {
    for (const raw of JUNK) expect(() => adapter.transform(raw, { now: NOW, resolvedHardwareId: null })).not.toThrow();
  });

  it("is deterministic (pure)", () => {
    for (const raw of FIXTURES[slug]) {
      const a = adapter.transform(structuredClone(raw), { now: NOW, resolvedHardwareId: null });
      const b = adapter.transform(structuredClone(raw), { now: NOW, resolvedHardwareId: null });
      expect(a).toEqual(b);
    }
  });
});

describe("enforceContract", () => {
  it("drops a record that claims another provider", () => {
    const [tive] = ADAPTERS;
    const result = tive.transform(samples.payloads[0].payload, { now: NOW, resolvedHardwareId: null });
    result.readings[0].sensor = { ...result.readings[0].sensor!, provider: "Elpro" };
    const checked = enforceContract(tive, result);
    expect(checked.status).toBe("partial");
    expect(checked.readings[0].sensor).toBeNull();
    expect(checked.issues.at(-1)).toMatchObject({ code: "CONTRACT_VIOLATION", scope: "sensor" });
  });

  it("rejects when every record fails", () => {
    const [tive] = ADAPTERS;
    const result = tive.transform(samples.payloads[2].payload, { now: NOW, resolvedHardwareId: null });
    result.readings[0].sensor = { ...result.readings[0].sensor!, timestamp: -1 };
    result.readings[0].location = { ...result.readings[0].location!, latitude: 999 };
    expect(enforceContract(tive, result).status).toBe("rejected");
  });
});
