import { authed, json, problem } from "@/lib/http";

const STATUSES = ["accepted", "partial", "duplicate", "conflict", "rejected"];
const CURSOR = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,6})?[+-]\d{2}(?::\d{2})?)\|([0-9a-f-]{36})$/;

export const GET = authed("events query", async (req, { requestId, sql, client }) => {
  const params = new URL(req.url).searchParams;
  const status = params.get("status");
  if (status && !STATUSES.includes(status)) {
    return problem(400, "invalid_parameter", `status must be one of ${STATUSES.join(", ")}`, requestId);
  }
  const cursorParam = params.get("cursor");
  const cursor = cursorParam?.match(CURSOR);
  if (cursorParam && !cursor) return problem(400, "invalid_parameter", "cursor must be a next_cursor value from a previous page", requestId);
  const limit = Math.min(Math.max(Number(params.get("limit")) || 50, 1), 200);
  const imei = params.get("device_imei");
  const provider = params.get("provider");

  const rows = await sql`
    select id, received_at, received_at::text || '|' || id as cursor, request_id, provider, status, device_imei, device_name,
           shipment_id, reading_at, issues, duplicate_of, processing_ms
    from ingest_events
    where provider = any(${client.allowed_providers})
      ${status ? sql`and status = ${status}` : sql``}
      ${imei ? sql`and device_imei = ${imei}` : sql``}
      ${provider ? sql`and provider = ${provider}` : sql``}
      ${cursor ? sql`and (received_at, id) < (${cursor[1]}::timestamptz, ${cursor[2]}::uuid)` : sql``}
    order by received_at desc, id desc
    limit ${limit}
  `;
  const nextCursor = rows.length === limit ? rows[rows.length - 1].cursor : null;
  return json({ request_id: requestId, events: rows, next_cursor: nextCursor }, 200, requestId);
});
