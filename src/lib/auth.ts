import { createHash, randomBytes } from "node:crypto";
import type { Sql } from "./db/client";

const MAX_KEY_LENGTH = 200;

export function hashApiKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

export function generateApiKey(): string {
  return "pxf_" + randomBytes(32).toString("base64url");
}

function extractApiKey(headers: Headers): string | null {
  const direct = headers.get("x-api-key")?.trim();
  if (direct) return direct;
  return headers.get("authorization")?.match(/^Bearer\s+(\S+)\s*$/i)?.[1] ?? null;
}

export interface ApiClient {
  id: string;
  name: string;
  allowed_providers: string[];
}

export async function authenticate(sql: Sql, headers: Headers): Promise<ApiClient | null> {
  const key = extractApiKey(headers);
  if (!key || key.length > MAX_KEY_LENGTH) return null;
  const [client] = await sql<ApiClient[]>`
    select id, name, allowed_providers from api_clients
    where key_hash = ${hashApiKey(key)} and is_active and revoked_at is null
  `;
  if (!client) return null;
  // Awaited: a serverless instance can be frozen as soon as the response is sent.
  await sql`
    update api_clients set last_used_at = now()
    where id = ${client.id} and (last_used_at is null or last_used_at < now() - interval '1 minute')
  `.catch(() => {});
  return client;
}
