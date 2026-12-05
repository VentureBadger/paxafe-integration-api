import { join } from "node:path";
import { connect } from "../src/lib/db/client";
import { migrate, readMigrations } from "../src/lib/db/migrate";

const url = process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL;
if (!url) {
  console.error("Set DATABASE_URL (or MIGRATION_DATABASE_URL for Supabase's direct connection)");
  process.exit(1);
}
const sql = connect(url, { max: 1 });

migrate(sql, readMigrations(join(process.cwd(), "supabase", "migrations")), console.log)
  .then((applied) => console.log(applied.length ? `${applied.length} migration(s) applied` : "database is up to date"))
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => sql.end());
