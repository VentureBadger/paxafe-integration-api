import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Sql } from "@/lib/db/client";
import { migrate, readMigrations, schemaVersion } from "@/lib/db/migrate";
import { connect, MIGRATIONS_DIR } from "./db";

const raw = connect();
const sql = raw as unknown as Sql;
const migrations = readMigrations(MIGRATIONS_DIR);

beforeAll(async () => {
  await sql.unsafe(`
    do $$ begin
      if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon; end if;
      if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated; end if;
    end $$;
    drop schema if exists public cascade; create schema public;
    grant usage on schema public to anon;
    alter default privileges in schema public grant all on tables to anon, authenticated;
  `);
});

afterAll(() => raw.end());

describe("migrate", () => {
  it("applies every migration once, even when two runners race", async () => {
    const [a, b] = await Promise.all([migrate(sql, migrations), migrate(sql, migrations)]);
    expect([...a, ...b].sort()).toEqual(migrations.map((m) => m.version));
    expect(await migrate(sql, migrations)).toEqual([]);
    expect(await schemaVersion(sql)).toBe(migrations.at(-1)!.version);
  });

  it("refuses to run when an applied migration was edited", async () => {
    const edited = migrations.map((m, i) => (i === 0 ? { ...m, checksum: "changed" } : m));
    await expect(migrate(sql, edited)).rejects.toThrow(/edited after it was applied/);
  });

  it("leaves Supabase's API roles with no access to the tables", async () => {
    const [{ count }] = await sql<{ count: number }[]>`
      select count(*)::int as count from information_schema.role_table_grants
      where table_schema = 'public' and grantee in ('anon', 'authenticated')
    `;
    expect(count).toBe(0);
  });
});
