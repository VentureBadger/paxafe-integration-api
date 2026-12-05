/**
 * Issue an API key, scoped to the providers it may post as. The plaintext key
 * is printed once and never stored.
 *
 *   npm run apikey:create -- "Tive production webhook"                       # Tive only (default)
 *   npm run apikey:create -- "Mock sender" --providers Tive,Elpro
 *   npm run apikey:create -- "Local dev" --providers Tive,Elpro --key pxf_fixed_dev_key   # fixed key (dev only)
 */
import { parseArgs } from "node:util";
import postgres from "postgres";
import { generateApiKey, hashApiKey } from "../src/lib/auth";
import { ADAPTERS } from "../src/lib/providers";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { providers: { type: "string", default: "Tive" }, key: { type: "string" } },
});
const name = positionals[0];
const url = process.env.DATABASE_URL;
if (!url || !name) {
  console.error('Usage: DATABASE_URL=... npm run apikey:create -- "<client name>" [--providers Tive,Elpro] [--key fixed]');
  process.exit(1);
}
const known = new Set(ADAPTERS.map((a) => a.provider as string));
const providers = values.providers!.split(",").map((p) => p.trim()).filter(Boolean);
const unknown = providers.filter((p) => !known.has(p));
if (unknown.length) {
  console.error(`Unknown provider(s): ${unknown.join(", ")}. Known: ${[...known].join(", ")}`);
  process.exit(1);
}

const local = /@(localhost|127\.0\.0\.1)[:/]/.test(url);
const sql = postgres(url, { max: 1, prepare: false, ssl: local ? false : "require" });

async function main() {
  const key = values.key ?? generateApiKey();
  await sql`
    insert into api_clients (name, key_prefix, key_hash, allowed_providers)
    values (${name}, ${key.slice(0, 8)}, ${hashApiKey(key)}, ${providers}::text[])
    on conflict (key_hash) do update set allowed_providers = excluded.allowed_providers
  `;
  console.log(`API key for "${name}" (providers: ${providers.join(", ")}):\n\n  ${key}\n\nStore it now; it cannot be shown again.`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => sql.end());
