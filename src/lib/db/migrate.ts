import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { inTransaction, type Sql } from "./client";

const MIGRATION_LOCK = 72_616_001;

interface Migration {
  version: string;
  sql: string;
  checksum: string;
}

export function readMigrations(dir: string): Migration[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((file) => {
      const sql = readFileSync(join(dir, file), "utf8");
      return { version: file.replace(/\.sql$/, ""), sql, checksum: createHash("sha256").update(sql).digest("hex") };
    });
}

export async function migrate(sql: Sql, migrations: Migration[], log: (line: string) => void = () => {}): Promise<string[]> {
  await inTransaction(sql, async (tx) => {
    await tx`select pg_advisory_xact_lock(${MIGRATION_LOCK})`;
    await tx`create table if not exists schema_migrations (version text primary key, checksum text, applied_at timestamptz not null default now())`;
    await tx`alter table schema_migrations add column if not exists checksum text`;
    await tx`alter table schema_migrations enable row level security`;
  });

  const applied: string[] = [];
  for (const m of migrations) {
    const done = await inTransaction(sql, async (tx) => {
      await tx`select pg_advisory_xact_lock(${MIGRATION_LOCK})`;
      const [row] = await tx<{ checksum: string | null }[]>`select checksum from schema_migrations where version = ${m.version}`;
      if (row) {
        if (row.checksum === null) await tx`update schema_migrations set checksum = ${m.checksum} where version = ${m.version}`;
        else if (row.checksum !== m.checksum) throw new Error(`${m.version} was edited after it was applied; add a new migration instead`);
        return false;
      }
      await tx`select set_config('lock_timeout', '5s', true)`;
      await tx.unsafe(m.sql);
      await tx`insert into schema_migrations (version, checksum) values (${m.version}, ${m.checksum})`;
      return true;
    });
    if (done) {
      applied.push(m.version);
      log(`applied ${m.version}`);
    }
  }

  const known = new Set(migrations.map((m) => m.version));
  const unknown = (await sql<{ version: string }[]>`select version from schema_migrations`).filter((r) => !known.has(r.version));
  if (unknown.length) log(`warning: database has migrations this checkout does not: ${unknown.map((r) => r.version).join(", ")}`);
  return applied;
}

export async function schemaVersion(sql: Sql): Promise<string | null> {
  const [row] = await sql<{ version: string }[]>`select max(version) as version from schema_migrations`;
  return row?.version ?? null;
}
