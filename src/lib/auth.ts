import { createHash, randomBytes } from "node:crypto";
import type { Sql } from "./db/client";

export const API_KEY_PREFIX = "pxf_";

export function hashApiKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

/** 32 random bytes, base64url: ~256 bits of entropy, so a fast hash (sha256) is sufficient at rest. */
export function generateApiKey(): string {
  return API_KEY_PREFIX + randomBytes(32).toString("base64url");
}

/** Accept `X-API-Key: <key>` (Tive webhook custom header) or `Authorization: Bearer <key>`. */
export function extractApiKey(headers: Headers): string | null {
  const direct = headers.get("x-api-key");
  if (direct?.trim()) return direct.trim();
  const auth = headers.get("authorization");
  const m = auth?.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

export interface ApiClient {
  id: string;
  name: string;
  key_prefix: string;
  /** PAXAFE provider names this key may post as (e.g. ["Tive"]). */
  allowed_providers: string[];
}

/**
 * Look the key up by its hash. Because only the hash is stored and we look it
 * up by an exact index match, there is no per-byte comparison to leak timing.
 */
export async function authenticate(sql: Sql, headers: Headers): Promise<ApiClient | null> {
  const key = extractApiKey(headers);
  if (!key || key.length > 200) return null;
  const rows = await sql<ApiClient[]>`
    select id, name, key_prefix, allowed_providers
    from api_clients
    where key_hash = ${hashApiKey(key)} and is_active and revoked_at is null
  `;
  const client = rows[0];
  if (!client) return null;
  // Throttled bookkeeping: at most one write per key per minute. Awaited, because a
  // serverless instance may be frozen as soon as the response is returned.
  await sql`
    update api_clients set last_used_at = now()
    where id = ${client.id} and (last_used_at is null or last_used_at < now() - interval '1 minute')
  `.catch(() => {});
  return client;
}
