from collections import Counter
from contextlib import nullcontext
from dataclasses import dataclass, field
from datetime import datetime

import psycopg

from .db import Conn, where
from .ingest import event_columns, persist_result, run_adapter, set_timeouts
from .providers import ADAPTERS, adapter_for_provider
from .transform.common import iso, to_ms

PAGE_SIZE = 100


@dataclass(frozen=True)
class ReprocessOptions:
    provider: str | None = None
    since: datetime | None = None
    until: datetime | None = None
    event_ids: list[str] | None = None
    stale_only: bool = False
    dry_run: bool = False
    limit: int | None = None


@dataclass
class ReprocessSummary:
    dry_run: bool
    events: int = 0
    skipped: int = 0
    status_changes: Counter = field(default_factory=Counter)
    sensor: Counter = field(default_factory=Counter)
    location: Counter = field(default_factory=Counter)
    orphaned_readings: int = 0


def stale_condition(opts: ReprocessOptions) -> tuple[str, tuple | None]:
    adapters = [a for a in ADAPTERS if a.provider == opts.provider] if opts.provider else ADAPTERS
    cases = " ".join("when %s then %s" for _ in adapters)
    versions = tuple(v for a in adapters for v in (a.provider, a.transform_version))
    return f"transform_version is distinct from (case provider {cases} end)", versions if opts.stale_only else None


def fetch_page(conn: Conn, opts: ReprocessOptions, after: dict | None, size: int) -> list[dict]:
    filters, params = where(
        ("provider = %s", opts.provider),
        stale_condition(opts),
        ("received_at >= %s", opts.since),
        ("received_at < %s", opts.until),
        ("id = any(%s::uuid[])", opts.event_ids),
        ("(received_at, id) > (%s::timestamptz, %s::uuid)", after and (after["cursor"], after["id"])),
    )
    return conn.execute(
        "select id::text, provider, status, raw_payload, received_at, received_at::text as cursor"
        f" from ingest_events where raw_payload is not null and {filters} order by received_at, id limit %s",
        [*params, size],
    ).fetchall()


def reprocess_events(conn: Conn, opts: ReprocessOptions) -> ReprocessSummary:
    summary = ReprocessSummary(dry_run=opts.dry_run)

    def replay(ev: dict) -> None:
        adapter = adapter_for_provider(ev["provider"])
        if not adapter:
            summary.skipped += 1
            return
        set_timeouts(conn)
        result = run_adapter(conn, adapter, ev["raw_payload"], now=to_ms(ev["received_at"]))
        persisted = persist_result(conn, adapter, result, ev["id"])
        for r in persisted.readings:
            summary.sensor[r["sensor"]["outcome"]] += 1
            summary.location[r["location"]["outcome"]] += 1

        def kept(kind: str) -> list[str]:
            return [iso(r["timestamp"]) for r in persisted.readings if r[kind]["stored"]]

        # Orphaned readings are counted, never deleted: removing regulated data is a human decision.
        orphans = conn.execute(
            "select (select count(*) from sensor_readings where event_id = %s and recorded_at <> all(%s::timestamptz[]))"
            " + (select count(*) from location_readings where event_id = %s and recorded_at <> all(%s::timestamptz[]))"
            " as orphans",
            [ev["id"], kept("sensor"), ev["id"], kept("location")],
        ).fetchone()
        summary.orphaned_readings += orphans["orphans"] if orphans else 0

        columns = event_columns(adapter, result, persisted)
        assignments = ", ".join(f"{c} = %s" for c in columns)
        conn.execute(
            f"update ingest_events set {assignments}, reprocessed_at = now() where id = %s",
            [*columns.values(), ev["id"]],
        )
        if persisted.status != ev["status"]:
            summary.status_changes[f"{ev['status']}->{persisted.status}"] += 1
        summary.events += 1

    after = None
    seen = 0
    # A dry run is one outer transaction, so each replay sees what the earlier ones would have written.
    with conn.transaction() if opts.dry_run else nullcontext():
        while opts.limit is None or seen < opts.limit:
            size = PAGE_SIZE if opts.limit is None else min(PAGE_SIZE, opts.limit - seen)
            page = fetch_page(conn, opts, after, size)
            if not page:
                break
            for ev in page:
                with conn.transaction():
                    replay(ev)
            after = page[-1]
            seen += len(page)
        if opts.dry_run:
            raise psycopg.Rollback()
    return summary
