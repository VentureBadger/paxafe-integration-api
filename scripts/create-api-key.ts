import { parseArgs } from "node:util";
import { generateApiKey, hashApiKey } from "../src/lib/auth";
import { connect } from "../src/lib/db/client";
import { ADAPTERS } from "../src/lib/providers";

const MIN_FIXED_KEY_LENGTH = 16;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { providers: { type: "string", default: "Tive" }, key: { type: "string" } },
});
const name = positionals[0];
const url = process.env.DATABASE_URL;
if (!url || !name) {
  console.error('Usage: DATABASE_URL=... npm run apikey:create -- "<client name>" [--providers Tive,Elpro] [--key <fixed dev key>]');
  process.exit(1);
}
const known = ADAPTERS.map((a) => a.provider as string);
const providers = values.providers!.split(",").map((p) => p.trim()).filter(Boolean);
const unknown = providers.filter((p) => !known.includes(p));
if (unknown.length) {
  console.error(`Unknown provider(s): ${unknown.join(", ")}. Known: ${known.join(", ")}`);
  process.exit(1);
}
if (values.key !== undefined && values.key.length < MIN_FIXED_KEY_LENGTH) {
  console.error(`--key must be at least ${MIN_FIXED_KEY_LENGTH} characters`);
  process.exit(1);
}

const sql = connect(url, { max: 1 });
const key = values.key ?? generateApiKey();

sql`
  insert into api_clients (name, key_prefix, key_hash, allowed_providers)
  values (${name}, ${key.slice(0, 8)}, ${hashApiKey(key)}, ${providers}::text[])
`
  .then(() => console.log(`API key for "${name}" (providers: ${providers.join(", ")}):\n\n  ${key}\n\nStore it now; it cannot be shown again. Revoke with: npm run apikey:revoke -- ${key.slice(0, 8)}`))
  .catch((err) => {
    console.error(err.code === "23505" ? "That key already exists." : err);
    process.exitCode = 1;
  })
  .finally(() => sql.end());
