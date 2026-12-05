/**
 * Issue an API key. The plaintext key is printed once and never stored.
 *
 *   DATABASE_URL=... npm run apikey:create -- "Tive production webhook"
 *   DATABASE_URL=... npm run apikey:create -- "Local dev" pxf_my_fixed_dev_key   # fixed key (dev only)
 */
import postgres from "postgres";
import { generateApiKey, hashApiKey } from "../src/lib/auth";

const [name, fixedKey] = process.argv.slice(2);
const url = process.env.DATABASE_URL;
if (!url || !name) {
  console.error('Usage: DATABASE_URL=... npm run apikey:create -- "<client name>" [fixed-key]');
  process.exit(1);
}
const local = /@(localhost|127\.0\.0\.1)[:/]/.test(url);
const sql = postgres(url, { max: 1, prepare: false, ssl: local ? false : "require" });

async function main() {
  const key = fixedKey ?? generateApiKey();
  await sql`
    insert into api_clients (name, key_prefix, key_hash)
    values (${name}, ${key.slice(0, 8)}, ${hashApiKey(key)})
    on conflict (key_hash) do nothing
  `;
  console.log(`API key for "${name}":\n\n  ${key}\n\nStore it now; it cannot be shown again.`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => sql.end());
