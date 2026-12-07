from collections import Counter
from contextlib import AbstractContextManager, nullcontext
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

import psycopg

from .db import Conn, where
from .ingest import event_columns, persist_result, run_adapter, set_timeouts
from .log import error_fields, log
from .providers import ADAPTERS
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
    status_changes: Counter = field(default_factory=Counter)
    sensor: Counter = field(default_factory=Counter)
    location: Counter = field(default_factory=Counter)
    orphaned_readings: int = 0
    failed: list[str] = field(default_factory=list)


def stale_condition(opts: ReprocessOptions) -> tuple[str, tuple | None]:
    cases = []
    versions = []
    for adapter in ADAPTERS:
        if opts.provider and adapter.provider != opts.provider:
            continue
        cases.append("when %s then %s")
        versions += [adapter.provider, adapter.transform_version]

    clause = f"transform_version is distinct from (case provider {' '.join(cases)} end)"
    if not opts.stale_only:
        return clause, None
    return clause, tuple(versions)


def fetch_page(conn: Conn, opts: ReprocessOptions, after: dict | None, size: int) -> list[dict]:
    after_key = None
    if after:
        after_key = (after["cursor"], after["id"])
    filters, params = where(
        ("provider = %s", opts.provider),
        ("provider = any(%s)", [a.provider for a in ADAPTERS]),
        stale_condition(opts),
        ("received_at >= %s", opts.since),
        ("received_at < %s", opts.until),
        ("id = any(%s::uuid[])", opts.event_ids),
        ("(received_at, id) > (%s::timestamptz, %s::uuid)", after_key),
    )
    return conn.execute(
        "select id::text, provider, status, raw_payload, received_at, received_at::text as cursor"
        f" from ingest_events where raw_payload is not null and {filters} order by received_at, id limit %s",
        [*params, size],
    ).fetchall()


def reprocess_events(conn: Conn, opts: ReprocessOptions) -> ReprocessSummary:
    summary = ReprocessSummary(dry_run=opts.dry_run)
    adapters = {a.provider: a for a in ADAPTERS}

    def replay(ev: dict) -> None:
        adapter = adapters[ev["provider"]]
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
        if orphans:
            summary.orphaned_readings += orphans["orphans"]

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
    outer: AbstractContextManager[Any] = nullcontext()
    if opts.dry_run:
        outer = conn.transaction()
    with outer:
        while opts.limit is None or seen < opts.limit:
            size = PAGE_SIZE
            if opts.limit is not None:
                size = min(PAGE_SIZE, opts.limit - seen)
            page = fetch_page(conn, opts, after, size)
            if not page:
                break
            for ev in page:
                try:
                    with conn.transaction():
                        replay(ev)
                except psycopg.Error as err:
                    log("error", "reprocess failed for an event", event_id=str(ev["id"]), **error_fields(err))
                    summary.failed.append(str(ev["id"]))
            after = page[-1]
            seen += len(page)
        if opts.dry_run:
            raise psycopg.Rollback()
    return summary
