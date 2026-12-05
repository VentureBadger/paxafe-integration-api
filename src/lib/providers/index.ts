import { elproAdapter } from "./elpro";
import { tiveAdapter } from "./tive";
import type { ProviderAdapter } from "./types";

/** Registered providers. Adding a vendor = implement ProviderAdapter and list it here. */
export const ADAPTERS: readonly ProviderAdapter[] = [tiveAdapter, elproAdapter];

const bySlug = new Map(ADAPTERS.map((a) => [a.slug, a]));
const byProvider = new Map(ADAPTERS.map((a) => [a.provider, a]));

export function adapterForSlug(slug: string): ProviderAdapter | undefined {
  return bySlug.get(slug.toLowerCase());
}

export function adapterForProvider(provider: string): ProviderAdapter | undefined {
  return byProvider.get(provider as ProviderAdapter["provider"]);
}

export type { ProviderAdapter } from "./types";
