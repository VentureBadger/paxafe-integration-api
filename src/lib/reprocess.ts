import type { Sql } from "./db/client";
import { eventSummary, persistResult, runAdapter, type IngestStatus, type WriteOutcome } from "./ingest";
import { adapterForProvider } from "./providers";

/**
 * Re-derive PAXAFE records from stored raw payloads with the CURRENT adapter
 * version. Use after fixing or extending a mapping (bump the adapter's
 * transformVersion first):
 *
 *   - readings this event owns are updated in place if their content changed
 *   - readings that now become derivable are inserted (e.g. an event rejected
 *     because its device name was unknown, now resolvable from the registry)
 *   - readings owned by a different event are never touched (first write wins)
 *   - readings this event produced before but no longer produces are REPORTED
 *     as orphaned, never deleted: removing regulated data is a human decision
 *
 * Each event is replayed with its original receive time as "now", so
 * time-relative validation (future timestamps) gives the same answer it would
 * have given at receipt.
 */

export interface ReprocessOptions {
  provider?: string;
  since?: Date;
  until?: Date;
  eventIds?: string[];
  /** Only events whose transform_version differs from the adapter's current one. */
  staleOnly?: boolean;
  /** Run everything inside one transaction and roll it back. */
  dryRun?: boolean;
  limit?: number;
}

type Counts<K extends string> = Partial<Record<K, number>>;

export interface ReprocessSummary {
  dry_run: boolean;
  events: number;
  skipped: number;
  status_changes: Counts<string>;
  sensor: Counts<WriteOutcome>;
  location: Counts<WriteOutcome>;
  orphaned_readings: number;
}

interface EventRow {
  id: string;
  provider: string;
  status: IngestStatus;
  raw_payload: unknown;
  received_at: Date;
  transform_version: string | null;
}

class DryRunRollback extends Error {}

const bump = <K extends string>(c: Counts<K>, k: K) => {
  c[k] = (c[k] ?? 0) + 1;
};

export async function reprocessEvents(sql: Sql, opts: ReprocessOptions = {}): Promise<ReprocessSummary> {
  const summary: ReprocessSummary = {
    dry_run: !!opts.dryRun,
    events: 0,
    skipped: 0,
    status_changes: {},
    sensor: {},
    location: {},
    orphaned_readings: 0,
  };

  const events = await sql<EventRow[]>`
    select id, provider, status, raw_payload, received_at, transform_version
    from ingest_events
    where raw_payload is not null
      and status in ('accepted', 'partial', 'rejected', 'duplicate')
      ${opts.provider ? sql`and provider = ${opts.provider}` : sql``}
      ${opts.since ? sql`and received_at >= ${opts.since}` : sql``}
      ${opts.until ? sql`and received_at < ${opts.until}` : sql``}
      ${opts.eventIds?.length ? sql`and id in ${sql(opts.eventIds)}` : sql``}
    order by received_at, id
    ${opts.limit ? sql`limit ${opts.limit}` : sql``}
  `;

  const processOne = async (tx: Sql, ev: EventRow) => {
    const adapter = adapterForProvider(ev.provider);
    if (!adapter || (opts.staleOnly && ev.transform_version === adapter.transformVersion)) {
      summary.skipped++;
      return;
    }
    const result = await runAdapter(tx, adapter, ev.raw_payload, ev.received_at.getTime());
    const persisted = await persistResult(tx, adapter, result, ev.id);

    for (const r of persisted.readings) {
      bump(summary.sensor, r.sensor.outcome);
      bump(summary.location, r.location.outcome);
    }

    const sensorTimes = persisted.readings.filter((r) => r.sensor.stored).map((r) => new Date(r.timestamp));
    const locationTimes = persisted.readings.filter((r) => r.location.stored).map((r) => new Date(r.timestamp));
    const [{ n: sensorOrphans }] = await tx<{ n: number }[]>`
      select count(*)::int as n from sensor_readings
      where event_id = ${ev.id} ${sensorTimes.length ? tx`and recorded_at not in ${tx(sensorTimes)}` : tx``}`;
    const [{ n: locationOrphans }] = await tx<{ n: number }[]>`
      select count(*)::int as n from location_readings
      where event_id = ${ev.id} ${locationTimes.length ? tx`and recorded_at not in ${tx(locationTimes)}` : tx``}`;
    summary.orphaned_readings += sensorOrphans + locationOrphans;

    const s = eventSummary(result);
    await tx`
      update ingest_events set
        status = ${persisted.status}, issues = ${tx.json(persisted.issues as never)},
        transform_version = ${adapter.transformVersion}, reprocessed_at = now(),
        device_imei = ${s.device_imei}, device_name = ${s.device_name}, account_id = ${s.account_id},
        shipment_id = ${s.shipment_id}, reading_at = ${s.reading_at}
      where id = ${ev.id}
    `;
    if (persisted.status !== ev.status) bump(summary.status_changes, `${ev.status}->${persisted.status}`);
    summary.events++;
  };

  if (opts.dryRun) {
    try {
      await sql.begin(async (transaction) => {
        const tx = transaction as unknown as Sql;
        for (const ev of events) await processOne(tx, ev);
        throw new DryRunRollback();
      });
    } catch (err) {
      if (!(err instanceof DryRunRollback)) throw err;
    }
  } else {
    // One transaction per event: a failure stops the run without leaving any event half-updated.
    for (const ev of events) {
      await sql.begin(async (transaction) => processOne(transaction as unknown as Sql, ev));
    }
  }
  return summary;
}
