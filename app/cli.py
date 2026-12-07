import argparse
import json
import os
import sys
from datetime import datetime
from pathlib import Path

from .auth import generate_api_key, hash_api_key
from .db import connect
from .migrate import migrate, read_migrations
from .providers import ADAPTERS
from .reprocess import ReprocessOptions, reprocess_events

MIN_FIXED_KEY_LENGTH = 16


def load_dotenv(path: Path = Path(".env")) -> None:
    if not path.exists():
        return
    for line in path.read_text().splitlines():
        key, sep, value = line.partition("=")
        if sep and not key.strip().startswith("#"):
            os.environ.setdefault(key.strip(), value.strip())


def database_url(*names: str) -> str:
    for name in names:
        if os.environ.get(name):
            return os.environ[name]
    sys.exit(f"Set {' or '.join(names)}")


def cmd_migrate(_: argparse.Namespace) -> None:
    with connect(database_url("MIGRATION_DATABASE_URL", "DATABASE_URL")) as conn:
        applied = migrate(conn, read_migrations(), print)
    if applied:
        print(f"{len(applied)} migration(s) applied")
    else:
        print("database is up to date")


def cmd_apikey_create(args: argparse.Namespace) -> None:
    known = [a.provider for a in ADAPTERS]
    providers = [p.strip() for p in args.providers.split(",") if p.strip()]
    unknown = [p for p in providers if p not in known]
    if unknown:
        sys.exit(f"Unknown provider(s): {', '.join(unknown)}. Known: {', '.join(known)}")
    if args.key is not None and len(args.key) < MIN_FIXED_KEY_LENGTH:
        sys.exit(f"--key must be at least {MIN_FIXED_KEY_LENGTH} characters")
    key = args.key or generate_api_key()
    with connect(database_url("DATABASE_URL")) as conn:
        exists = conn.execute("select 1 from api_clients where key_hash = %s", [hash_api_key(key)]).fetchone()
        if exists:
            sys.exit("That key already exists.")
        conn.execute(
            "insert into api_clients (name, key_prefix, key_hash, allowed_providers) values (%s, %s, %s, %s)",
            [args.name, key[:8], hash_api_key(key), providers],
        )
    print(f'API key for "{args.name}" (providers: {", ".join(providers)}):\n\n  {key}\n')
    print(f"Store it now; it cannot be shown again. Revoke with: paxafe apikey-revoke {key[:8]}")


def cmd_apikey_revoke(args: argparse.Namespace) -> None:
    with connect(database_url("DATABASE_URL")) as conn:
        matches = conn.execute(
            "select id, name from api_clients where key_prefix = %s and revoked_at is null", [args.prefix]
        ).fetchall()
        if not matches:
            sys.exit(f"No active key with prefix {args.prefix}")
        if len(matches) > 1:
            sys.exit(f"{len(matches)} active keys share prefix {args.prefix}; revoke by id in SQL")
        conn.execute("update api_clients set revoked_at = now() where id = %s", [matches[0]["id"]])
    print(f"revoked {args.prefix}… ({matches[0]['name']})")


def optional_time(value: str | None) -> datetime | None:
    if not value:
        return None
    return datetime.fromisoformat(value)


def cmd_reprocess(args: argparse.Namespace) -> None:
    opts = ReprocessOptions(
        provider=args.provider,
        since=optional_time(args.since),
        until=optional_time(args.until),
        event_ids=args.event,
        stale_only=args.stale,
        dry_run=args.dry_run,
        limit=args.limit,
    )
    with connect(database_url("DATABASE_URL")) as conn:
        summary = reprocess_events(conn, opts)
    print(json.dumps(vars(summary), indent=2))


def main(argv: list[str] | None = None) -> None:
    load_dotenv()
    parser = argparse.ArgumentParser(prog="paxafe")
    commands = parser.add_subparsers(required=True)

    commands.add_parser("migrate", help="apply pending SQL migrations").set_defaults(run=cmd_migrate)

    create = commands.add_parser("apikey-create", help="create an API key (printed once)")
    create.add_argument("name")
    create.add_argument("--providers", default="Tive", help="comma-separated provider names")
    create.add_argument("--key", help="fixed key, for local development only")
    create.set_defaults(run=cmd_apikey_create)

    revoke = commands.add_parser("apikey-revoke", help="revoke a key by its 8-character prefix")
    revoke.add_argument("prefix")
    revoke.set_defaults(run=cmd_apikey_revoke)

    reprocess = commands.add_parser("reprocess", help="replay stored payloads through the current adapters")
    reprocess.add_argument("--provider")
    reprocess.add_argument("--since")
    reprocess.add_argument("--until")
    reprocess.add_argument("--event", action="append")
    reprocess.add_argument("--stale", action="store_true")
    reprocess.add_argument("--dry-run", action="store_true")
    reprocess.add_argument("--limit", type=int)
    reprocess.set_defaults(run=cmd_reprocess)

    args = parser.parse_args(argv)
    args.run(args)


if __name__ == "__main__":
    main()
