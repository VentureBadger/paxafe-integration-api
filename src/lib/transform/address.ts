import type { PxAddress } from "./types";

/**
 * Best-effort split of Tive's single FormattedAddress string into PAXAFE's
 * structured address. Tive does not send address components, so this is a
 * heuristic over the common Google-style "street, locality, ST 12345, Country"
 * layout. full_address always carries the untouched original, so nothing is
 * lost when the heuristic cannot classify a part. Parts we cannot classify are
 * left null rather than guessed.
 *
 *   "114 Hunts Point Market, Bronx, NY 10474, USA"
 *      -> street "114 Hunts Point Market", locality "Bronx", state "NY", postal "10474", country "USA"
 *   "San Francisco, CA 94102, USA" -> locality, state, postal, country
 *   "London, UK"                   -> locality "London", country "UK"
 */

// "NY 10474", "CA 94102-1234", "ON M5V 3L9", or just "NY"
const REGION_POSTAL = /^([A-Z]{2,3})(?:\s+([A-Z0-9][A-Z0-9 -]{1,9}))?$/;
const POSTAL_ONLY = /^(?=.*\d)[A-Z0-9][A-Z0-9 -]{2,9}$/;

export function parseFormattedAddress(formatted: string | null | undefined): PxAddress | null {
  if (typeof formatted !== "string") return null;
  const full = formatted.trim().replace(/\s+/g, " ");
  if (!full) return null;

  const address: PxAddress = {
    street: null,
    locality: null,
    state: null,
    country: null,
    postal_code: null,
    full_address: full,
  };

  const parts = full.split(",").map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) return address; // a single token is ambiguous; keep only full_address

  address.country = parts.pop() ?? null;

  const regionPart = parts[parts.length - 1];
  const region = regionPart.match(REGION_POSTAL);
  if (region && (region[2] === undefined || /\d/.test(region[2]))) {
    address.state = region[1];
    address.postal_code = region[2] ?? null;
    parts.pop();
  } else if (POSTAL_ONLY.test(regionPart)) {
    address.postal_code = regionPart;
    parts.pop();
  }

  if (parts.length > 0) address.locality = parts.pop() ?? null;
  if (parts.length > 0) address.street = parts.join(", ");

  return address;
}
