from collections import Counter
from dataclasses import dataclass, field
from datetime import datetime

import psycopg
from psycopg import sql

from .db import Conn
from .ingest import event_columns, persist_result, run_adapter, set_timeouts
from .providers import adapter_for_provider
from .transform.common import iso, to_ms

PAGE_SIZE = 500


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


def fetch_page(conn: Conn, opts: ReprocessOptions, after: dict | None, size: int) -> list[dict]:
    adapter = adapter_for_provider(opts.provider) if opts.provider else None
    filters = ["raw_payload is not null"]
    params: list = []
    if opts.provider:
        filters.append("provider = %s")
        params.append(opts.provider)
    if opts.stale_only and adapter:
        filters.append("transform_version is distinct from %s")
        params.append(adapter.transform_version)
    if opts.since:
        filters.append("received_at >= %s")
        params.append(opts.since)
    if opts.until:
        filters.append("received_at < %s")
        params.append(opts.until)
    if opts.event_ids:
        filters.append("id = any(%s::uuid[])")
        params.append(opts.event_ids)
    if after:
        filters.append("(received_at, id) > (%s::timestamptz, %s::uuid)")
        params += [after["cursor"], after["id"]]
    query = (
        "select id::text, provider, status, raw_payload, received_at, received_at::text as cursor, transform_version"
        f" from ingest_events where {' and '.join(filters)} order by received_at, id limit %s"
    )
    return conn.execute(query, [*params, size]).fetchall()


def reprocess_events(conn: Conn, opts: ReprocessOptions) -> ReprocessSummary:
    """Replays stored raw payloads through the current adapters, one transaction per event.

    Each event replays with its original receive time as "now" so time-relative checks give the answers they gave at
    receipt. Orphaned readings are counted, never deleted: removing regulated data is a human decision.
    """
    summary = ReprocessSummary(dry_run=opts.dry_run)

    def replay(ev: dict) -> None:
        adapter = adapter_for_provider(ev["provider"])
        if not adapter or (opts.stale_only and ev["transform_version"] == adapter.transform_version):
            summary.skipped += 1
            return
        set_timeouts(conn)
        result = run_adapter(conn, adapter, ev["raw_payload"], to_ms(ev["received_at"]))
        persisted = persist_result(conn, adapter, result, ev["id"])
        for r in persisted.readings:
            summary.sensor[r["sensor"]["outcome"]] += 1
            summary.location[r["location"]["outcome"]] += 1

        def kept(kind: str) -> list[str]:
            return [iso(r["timestamp"]) for r in persisted.readings if r[kind]["stored"]]

        orphans = conn.execute(
            "select (select count(*) from sensor_readings where event_id = %s and recorded_at <> all(%s::timestamptz[]))"
            " + (select count(*) from location_readings where event_id = %s and recorded_at <> all(%s::timestamptz[]))"
            " as orphans",
            [ev["id"], kept("sensor"), ev["id"], kept("location")],
        ).fetchone()
        summary.orphaned_readings += orphans["orphans"] if orphans else 0

        columns = event_columns(adapter, result, persisted)
        assignments = sql.SQL(", ").join(sql.SQL("{} = %s").format(sql.Identifier(c)) for c in columns)
        conn.execute(
            sql.SQL("update ingest_events set {}, reprocessed_at = now() where id = %s").format(assignments),
            [*columns.values(), ev["id"]],
        )
        if persisted.status != ev["status"]:
            summary.status_changes[f"{ev['status']}->{persisted.status}"] += 1
        summary.events += 1
        if opts.dry_run:
            raise psycopg.Rollback()

    after = None
    remaining = opts.limit if opts.limit is not None else float("inf")
    while remaining > 0:
        page = fetch_page(conn, opts, after, int(min(PAGE_SIZE, remaining)))
        if not page:
            break
        for ev in page:
            with conn.transaction():
                replay(ev)
        after = page[-1]
        remaining -= len(page)
    return summary
