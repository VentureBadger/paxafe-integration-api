import { json, log, problem, requestIdFrom, withAuth } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function parseTime(v: string | null): Date | null | "invalid" {
  if (!v) return null;
  const n = /^\d+$/.test(v) ? Number(v) : Date.parse(v);
  return Number.isFinite(n) ? new Date(n) : "invalid";
}

/**
 * GET /api/readings?device_imei=|device_id=|shipment_id=&provider=&from=&to=&limit=
 * Normalized PAXAFE records (exactly as validated and stored), newest first.
 * from/to accept epoch ms or ISO timestamps.
 */
export async function GET(req: Request) {
  const requestId = requestIdFrom(req);
  const auth = await withAuth(req, requestId);
  if ("response" in auth) return auth.response;
  const { sql } = auth;

  const p = new URL(req.url).searchParams;
  const imei = p.get("device_imei");
  const deviceId = p.get("device_id");
  const shipmentId = p.get("shipment_id");
  const provider = p.get("provider");
  const from = parseTime(p.get("from"));
  const to = parseTime(p.get("to"));
  if (from === "invalid" || to === "invalid") {
    return problem(400, "invalid_parameter", "from/to must be epoch ms or ISO timestamps", requestId);
  }
  const limit = Math.min(Math.max(Number(p.get("limit") ?? 100) || 100, 1), 500);

  const filter = sql`
    where true
      ${imei ? sql`and device_imei = ${imei}` : sql``}
      ${deviceId ? sql`and device_id = ${deviceId}` : sql``}
      ${shipmentId ? sql`and shipment_id = ${shipmentId}` : sql``}
      ${provider ? sql`and provider = ${provider}` : sql``}
      ${from ? sql`and recorded_at >= ${from}` : sql``}
      ${to ? sql`and recorded_at <= ${to}` : sql``}
  `;

  try {
    const [sensor, location] = await Promise.all([
      sql`select px_payload, quality_flags from sensor_readings ${filter} order by recorded_at desc limit ${limit}`,
      sql`select px_payload, quality_flags from location_readings ${filter} order by recorded_at desc limit ${limit}`,
    ]);
    return json(
      {
        request_id: requestId,
        sensor: sensor.map((r) => ({ ...r.px_payload, _quality_flags: r.quality_flags })),
        location: location.map((r) => ({ ...r.px_payload, _quality_flags: r.quality_flags })),
      },
      200,
      requestId,
    );
  } catch (err) {
    log("error", "readings query failed", { request_id: requestId, err: String(err) });
    return problem(503, "service_unavailable", "Temporarily unable to query readings", requestId);
  }
}
