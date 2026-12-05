import { connect } from "../src/lib/db/client";

const prefix = process.argv[2];
const url = process.env.DATABASE_URL;
if (!url || !prefix) {
  console.error("Usage: DATABASE_URL=... npm run apikey:revoke -- <key prefix, e.g. pxf_AbCd>");
  process.exit(1);
}
const sql = connect(url, { max: 1 });

async function revoke() {
  const matches = await sql<{ id: string; name: string }[]>`select id, name from api_clients where key_prefix = ${prefix} and revoked_at is null`;
  if (matches.length !== 1) {
    console.error(matches.length ? `${matches.length} active keys share prefix ${prefix}; revoke by id in SQL` : `No active key with prefix ${prefix}`);
    process.exitCode = 1;
    return;
  }
  await sql`update api_clients set revoked_at = now() where id = ${matches[0].id}`;
  console.log(`revoked ${prefix}… (${matches[0].name})`);
}

revoke()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => sql.end());
