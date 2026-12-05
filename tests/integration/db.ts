import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import postgres from "postgres";

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://postgres:postgres@localhost:54329/paxafe_test";

export function connect() {
  return postgres(TEST_DATABASE_URL, { max: 5, prepare: false, onnotice: () => {} });
}

/** Rebuild the schema from the real migration files, so tests exercise exactly what is deployed. */
export async function resetDatabase(sql: postgres.Sql) {
  await sql.unsafe("drop schema if exists public cascade; create schema public;");
  const dir = join(process.cwd(), "supabase", "migrations");
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    await sql.unsafe(readFileSync(join(dir, file), "utf8"));
  }
}
