import { json, log, problem, requestIdFrom, withAuth } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const STATUSES = new Set(["accepted", "partial", "duplicate", "rejected"]);

/**
 * GET /api/events?status=rejected&provider=Tive&device_imei=...&limit=50&before=<iso>
 * Ingestion log, newest first. Keyset-paginated on received_at via `before`.
 */
export async function GET(req: Request) {
  const requestId = requestIdFrom(req);
  const auth = await withAuth(req, requestId);
  if ("response" in auth) return auth.response;
  const { sql } = auth;

  const params = new URL(req.url).searchParams;
  const status = params.get("status");
  if (status && !STATUSES.has(status)) {
    return problem(400, "invalid_parameter", `status must be one of ${[...STATUSES].join(", ")}`, requestId);
  }
  const limit = Math.min(Math.max(Number(params.get("limit") ?? 50) || 50, 1), 200);
  const before = params.get("before");
  if (before && Number.isNaN(Date.parse(before))) {
    return problem(400, "invalid_parameter", "before must be an ISO timestamp", requestId);
  }
  const imei = params.get("device_imei");
  const provider = params.get("provider");

  try {
    const rows = await sql`
      select id, received_at, request_id, provider, status, device_imei, device_name, shipment_id,
             reading_at, issues, duplicate_of, processing_ms
      from ingest_events
      where true
        ${status ? sql`and status = ${status}` : sql``}
        ${imei ? sql`and device_imei = ${imei}` : sql``}
        ${provider ? sql`and provider = ${provider}` : sql``}
        ${before ? sql`and received_at < ${new Date(before)}` : sql``}
      order by received_at desc
      limit ${limit}
    `;
    const next = rows.length === limit ? (rows[rows.length - 1].received_at as Date).toISOString() : null;
    return json({ request_id: requestId, events: rows, next_before: next }, 200, requestId);
  } catch (err) {
    log("error", "events query failed", { request_id: requestId, err: String(err) });
    return problem(503, "service_unavailable", "Temporarily unable to query events", requestId);
  }
}
