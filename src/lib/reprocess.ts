import { inTransaction, type Sql } from "./db/client";
import { eventColumns, persistResult, runAdapter, TX_LOCK_TIMEOUT, TX_STATEMENT_TIMEOUT, type IngestStatus, type WriteOutcome } from "./ingest";
import { adapterForProvider } from "./providers";

export interface ReprocessOptions {
  provider?: string;
  since?: Date;
  until?: Date;
  eventIds?: string[];
  staleOnly?: boolean;
  dryRun?: boolean;
  limit?: number;
}

type Counts = Record<string, number>;

export interface ReprocessSummary {
  dry_run: boolean;
  events: number;
  skipped: number;
  status_changes: Counts;
  sensor: Partial<Record<WriteOutcome, number>>;
  location: Partial<Record<WriteOutcome, number>>;
  orphaned_readings: number;
}

interface EventRow {
  id: string;
  provider: string;
  status: IngestStatus;
  raw_payload: unknown;
  received_at: Date;
  cursor: string;
  transform_version: string | null;
}

const PAGE_SIZE = 500;

class DryRunRollback extends Error {}

const bump = (counts: Counts, key: string) => {
  counts[key] = (counts[key] ?? 0) + 1;
};

async function fetchPage(sql: Sql, opts: ReprocessOptions, after: EventRow | null, size: number) {
  const current = opts.provider ? adapterForProvider(opts.provider)?.transformVersion : undefined;
  return sql<EventRow[]>`
    select id, provider, status, raw_payload, received_at, received_at::text as cursor, transform_version from ingest_events
    where raw_payload is not null
      ${opts.provider ? sql`and provider = ${opts.provider}` : sql``}
      ${opts.staleOnly && current ? sql`and transform_version is distinct from ${current}` : sql``}
      ${opts.since ? sql`and received_at >= ${opts.since}` : sql``}
      ${opts.until ? sql`and received_at < ${opts.until}` : sql``}
      ${opts.eventIds?.length ? sql`and id in ${sql(opts.eventIds)}` : sql``}
      ${after ? sql`and (received_at, id) > (${after.cursor}::timestamptz, ${after.id})` : sql``}
    order by received_at, id
    limit ${size}
  `;
}

// Replayed with the original receive time as "now" so future-timestamp checks match. Orphaned readings are
// reported, never deleted: removing regulated data is a human decision.
export async function reprocessEvents(sql: Sql, opts: ReprocessOptions = {}): Promise<ReprocessSummary> {
  const summary: ReprocessSummary = { dry_run: !!opts.dryRun, events: 0, skipped: 0, status_changes: {}, sensor: {}, location: {}, orphaned_readings: 0 };

  const replay = async (tx: Sql, ev: EventRow) => {
    const adapter = adapterForProvider(ev.provider);
    if (!adapter || (opts.staleOnly && ev.transform_version === adapter.transformVersion)) {
      summary.skipped++;
      return;
    }
    await tx`select set_config('statement_timeout', ${TX_STATEMENT_TIMEOUT}, true), set_config('lock_timeout', ${TX_LOCK_TIMEOUT}, true)`;
    const result = await runAdapter(tx, adapter, ev.raw_payload, ev.received_at.getTime());
    const persisted = await persistResult(tx, adapter, result, ev.id);
    for (const r of persisted.readings) {
      bump(summary.sensor, r.sensor.outcome);
      bump(summary.location, r.location.outcome);
    }

    const times = (kind: "sensor" | "location") =>
      persisted.readings.filter((r) => r[kind].stored).map((r) => new Date(r.timestamp).toISOString());
    const [{ orphans }] = await tx<{ orphans: number }[]>`
      select (select count(*) from sensor_readings where event_id = ${ev.id} and recorded_at <> all(${times("sensor")}::timestamptz[]))
           + (select count(*) from location_readings where event_id = ${ev.id} and recorded_at <> all(${times("location")}::timestamptz[]))
        as orphans
    `;
    summary.orphaned_readings += Number(orphans);

    await tx`update ingest_events set ${tx({ ...eventColumns(tx, adapter, result, persisted), reprocessed_at: new Date() })} where id = ${ev.id}`;
    if (persisted.status !== ev.status) bump(summary.status_changes, `${ev.status}->${persisted.status}`);
    summary.events++;
    if (opts.dryRun) throw new DryRunRollback();
  };

  let after: EventRow | null = null;
  let remaining = opts.limit ?? Infinity;
  while (remaining > 0) {
    const page = await fetchPage(sql, opts, after, Math.min(PAGE_SIZE, remaining));
    for (const ev of page) {
      await inTransaction(sql, (tx) => replay(tx, ev)).catch((err) => {
        if (!(err instanceof DryRunRollback)) throw err;
      });
    }
    if (page.length === 0) break;
    after = page[page.length - 1];
    remaining -= page.length;
  }
  return summary;
}
