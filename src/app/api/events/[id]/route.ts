import { json, log, problem, requestIdFrom, withAuth } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** GET /api/events/:id - one ingestion event with its raw payload and the PAXAFE records it produced. */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const requestId = requestIdFrom(req);
  const auth = await withAuth(req, requestId);
  if ("response" in auth) return auth.response;
  const { sql } = auth;

  const { id } = await ctx.params;
  if (!UUID.test(id)) return problem(400, "invalid_parameter", "id must be a UUID", requestId);

  try {
    const [event] = await sql`
      select id, received_at, request_id, status, device_imei, device_name, account_id, shipment_id,
             reading_at, issues, duplicate_of, processing_ms, raw_payload, raw_body
      from ingest_events where id = ${id}
    `;
    if (!event) return problem(404, "not_found", "No such event", requestId);
    const [sensor] = await sql`select px_payload, quality_flags, probe_temperature_c from sensor_readings where event_id = ${id}`;
    const [location] = await sql`select px_payload, quality_flags from location_readings where event_id = ${id}`;
    return json(
      {
        request_id: requestId,
        event,
        sensor: sensor ? { ...sensor.px_payload, _quality_flags: sensor.quality_flags, _probe_temperature: sensor.probe_temperature_c === null ? null : Number(sensor.probe_temperature_c) } : null,
        location: location ? { ...location.px_payload, _quality_flags: location.quality_flags } : null,
      },
      200,
      requestId,
    );
  } catch (err) {
    log("error", "event query failed", { request_id: requestId, err: String(err) });
    return problem(503, "service_unavailable", "Temporarily unable to query event", requestId);
  }
}
