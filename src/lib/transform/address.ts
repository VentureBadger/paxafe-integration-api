import type { PxAddress } from "./types";

const REGION_POSTAL = /^([A-Z]{2,3})(?:\s+([A-Z0-9][A-Z0-9 -]{1,9}))?$/;
const POSTAL_ONLY = /^(?=.*\d)[A-Z0-9][A-Z0-9 -]{2,9}$/;

export function parseFormattedAddress(formatted: string | null | undefined): PxAddress | null {
  if (typeof formatted !== "string") return null;
  const full = formatted.trim().replace(/\s+/g, " ");
  if (!full) return null;

  const address: PxAddress = { street: null, locality: null, state: null, country: null, postal_code: null, full_address: full };
  const parts = full.split(",").map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) return address;

  if (!/\d/.test(parts[parts.length - 1])) address.country = parts.pop()!;

  const region = parts[parts.length - 1].match(REGION_POSTAL);
  if (region && (region[2] === undefined || /\d/.test(region[2]))) {
    address.state = region[1];
    address.postal_code = region[2] ?? null;
    parts.pop();
  } else if (POSTAL_ONLY.test(parts[parts.length - 1])) {
    address.postal_code = parts.pop()!;
  } else if (parts.length > 1) {
    return address;
  }

  address.locality = parts.pop() ?? null;
  return address;
}
