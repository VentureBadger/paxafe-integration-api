from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace

import pytest

from app.db import connect
from app.migrate import migrate, read_migrations, schema_version
from tests.integration.conftest import TEST_DATABASE_URL

MIGRATIONS = read_migrations()


@pytest.fixture
def empty_db():
    with connect(TEST_DATABASE_URL) as conn:
        conn.execute(
            """
            do $$ begin
              if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon; end if;
              if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated; end if;
            end $$;
            drop schema if exists public cascade; create schema public;
            grant usage on schema public to anon;
            alter default privileges in schema public grant all on tables to anon, authenticated;
            """
        )
        yield conn


def run_migrate(_=None):
    with connect(TEST_DATABASE_URL) as conn:
        return migrate(conn, MIGRATIONS)


def test_applies_every_migration_once_even_when_two_runners_race(empty_db):
    with ThreadPoolExecutor(2) as pool:
        a, b = pool.map(run_migrate, range(2))
    assert sorted(a + b) == [m.version for m in MIGRATIONS]
    assert run_migrate() == []
    assert schema_version(empty_db) == MIGRATIONS[-1].version


def test_refuses_to_run_when_an_applied_migration_was_edited(empty_db):
    run_migrate()
    edited = [replace(MIGRATIONS[0], checksum="changed"), *MIGRATIONS[1:]]
    with pytest.raises(RuntimeError, match="edited after it was applied"):
        migrate(empty_db, edited)


def test_supabase_api_roles_have_no_access_to_the_tables(empty_db):
    run_migrate()
    grants = empty_db.execute(
        "select count(*)::int as n from information_schema.role_table_grants"
        " where table_schema = 'public' and grantee in ('anon', 'authenticated')"
    ).fetchone()
    assert grants["n"] == 0
