import { join } from "node:path";
import postgres from "postgres";
import type { Sql } from "@/lib/db/client";
import { migrate, readMigrations } from "@/lib/db/migrate";

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://postgres:postgres@localhost:54329/paxafe_test";

export const MIGRATIONS_DIR = join(process.cwd(), "supabase", "migrations");

export function connect() {
  return postgres(TEST_DATABASE_URL, { max: 5, prepare: false, onnotice: () => {} });
}

export async function resetDatabase(sql: postgres.Sql) {
  await sql.unsafe("drop schema if exists public cascade; create schema public;");
  await migrate(sql as unknown as Sql, readMigrations(MIGRATIONS_DIR));
}
