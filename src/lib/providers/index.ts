import { elproAdapter } from "./elpro";
import { tiveAdapter } from "./tive";
import type { ProviderAdapter } from "./types";

export const ADAPTERS: readonly ProviderAdapter[] = [tiveAdapter, elproAdapter];

export function adapterForSlug(slug: string): ProviderAdapter | undefined {
  return ADAPTERS.find((a) => a.slug === slug.toLowerCase());
}

export function adapterForProvider(provider: string): ProviderAdapter | undefined {
  return ADAPTERS.find((a) => a.provider === provider);
}
