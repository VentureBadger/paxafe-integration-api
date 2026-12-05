import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "../src/lib/db/client";

const url = process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL;
if (!url) {
  console.error("Set DATABASE_URL (or MIGRATION_DATABASE_URL for Supabase's direct connection)");
  process.exit(1);
}
const sql = connect(url, { max: 1 });
const dir = join(process.cwd(), "supabase", "migrations");

async function main() {
  await sql`create table if not exists schema_migrations (version text primary key, applied_at timestamptz not null default now())`;
  await sql`alter table schema_migrations enable row level security`;
  const applied = new Set((await sql<{ version: string }[]>`select version from schema_migrations`).map((r) => r.version));
  const pending = readdirSync(dir).filter((f) => f.endsWith(".sql") && !applied.has(f.replace(/\.sql$/, ""))).sort();
  for (const file of pending) {
    await sql.begin(async (tx) => {
      await tx.unsafe(readFileSync(join(dir, file), "utf8"));
      await tx`insert into schema_migrations (version) values (${file.replace(/\.sql$/, "")})`;
    });
    console.log(`applied ${file}`);
  }
  console.log(pending.length ? `${pending.length} migration(s) applied` : "database is up to date");
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => sql.end());
