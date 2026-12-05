import { getSql } from "@/lib/db/client";
import { schemaVersion } from "@/lib/db/migrate";
import { errorFields, log } from "@/lib/http";

export async function GET() {
  const headers = { "cache-control": "no-store" };
  try {
    const schema = await schemaVersion(getSql());
    return Response.json({ status: "ok", database: "ok", schema }, { headers });
  } catch (err) {
    log("error", "health check failed", errorFields(err));
    return Response.json({ status: "degraded", database: "unreachable" }, { status: 503, headers });
  }
}
