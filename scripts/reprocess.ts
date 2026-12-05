import { parseArgs } from "node:util";
import { connect } from "../src/lib/db/client";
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

if (!process.env.DATABASE_URL) {
  console.error("Set DATABASE_URL");
  process.exit(1);
}
const sql = connect(process.env.DATABASE_URL, { max: 1 });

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
