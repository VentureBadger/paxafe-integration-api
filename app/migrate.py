import hashlib
from dataclasses import dataclass
from pathlib import Path

from .db import Conn

MIGRATIONS_DIR = Path(__file__).parent.parent / "supabase" / "migrations"
MIGRATION_LOCK = 72_616_001


@dataclass(frozen=True)
class Migration:
    version: str
    sql: str
    checksum: str


def read_migrations(directory: Path = MIGRATIONS_DIR) -> list[Migration]:
    migrations = []
    for path in sorted(directory.glob("*.sql")):
        sql = path.read_text()
        migrations.append(Migration(path.stem, sql, hashlib.sha256(sql.encode()).hexdigest()))
    return migrations


def migrate(conn: Conn, migrations: list[Migration], log=lambda line: None) -> list[str]:
    with conn.transaction():
        conn.execute("select pg_advisory_xact_lock(%s)", [MIGRATION_LOCK])
        conn.execute(
            "create table if not exists schema_migrations"
            " (version text primary key, checksum text, applied_at timestamptz not null default now())"
        )
        conn.execute("alter table schema_migrations enable row level security")

    applied = []
    for m in migrations:
        with conn.transaction():
            conn.execute("select pg_advisory_xact_lock(%s)", [MIGRATION_LOCK])
            row = conn.execute("select checksum from schema_migrations where version = %s", [m.version]).fetchone()
            if row:
                if row["checksum"] is None:
                    conn.execute(
                        "update schema_migrations set checksum = %s where version = %s", [m.checksum, m.version]
                    )
                elif row["checksum"] != m.checksum:
                    raise RuntimeError(f"{m.version} was edited after it was applied; add a new migration instead")
                continue
            conn.execute("select set_config('lock_timeout', '5s', true)")
            conn.execute(m.sql.encode())
            conn.execute("insert into schema_migrations (version, checksum) values (%s, %s)", [m.version, m.checksum])
        applied.append(m.version)
        log(f"applied {m.version}")

    known = {m.version for m in migrations}
    unknown = [r["version"] for r in conn.execute("select version from schema_migrations") if r["version"] not in known]
    if unknown:
        log(f"warning: database has migrations this checkout does not: {', '.join(unknown)}")
    return applied


def schema_version(conn: Conn) -> str | None:
    row = conn.execute("select max(version) as version from schema_migrations").fetchone()
    return row["version"] if row else None
