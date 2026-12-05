/**
 * Re-derive PAXAFE records from stored raw payloads with the current adapters.
 *
 *   npm run reprocess -- --dry-run                    # what would change, across all providers
 *   npm run reprocess -- --provider Tive --stale      # only events from an older transform version
 *   npm run reprocess -- --since 2026-12-01 --until 2026-12-05
 *   npm run reprocess -- --event <uuid> --event <uuid>
 */
import { parseArgs } from "node:util";
import postgres from "postgres";
import { reprocessEvents } from "../src/lib/reprocess";

const { values } = parseArgs({
  options: {
    provider: { type: "string" },
    since: { type: "string" },
    until: { type: "string" },
    event: { type: "string", multiple: true },
    stale: { type: "boolean", default: false },
    "dry-run": { type: "boolean", default: false },
    limit: { type: "string" },
  },
});

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("Set DATABASE_URL");
  process.exit(1);
}
const local = /@(localhost|127\.0\.0\.1)[:/]/.test(url);
const sql = postgres(url, { max: 1, prepare: false, ssl: local ? false : "require", onnotice: () => {} });

reprocessEvents(sql, {
  provider: values.provider,
  since: values.since ? new Date(values.since) : undefined,
  until: values.until ? new Date(values.until) : undefined,
  eventIds: values.event,
  staleOnly: values.stale,
  dryRun: values["dry-run"],
  limit: values.limit ? Number(values.limit) : undefined,
})
  .then((summary) => console.log(JSON.stringify(summary, null, 2)))
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => sql.end());
