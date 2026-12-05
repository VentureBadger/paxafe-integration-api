import { authed, json, problem } from "@/lib/http";

function parseTime(v: string | null): Date | null | "invalid" {
  if (!v) return null;
  const ms = /^\d+$/.test(v) ? Number(v) : Date.parse(v);
  return Number.isFinite(ms) ? new Date(ms) : "invalid";
}

export const GET = authed("readings query", async (req, { requestId, sql, client }) => {
  const p = new URL(req.url).searchParams;
  const imei = p.get("device_imei");
  const deviceId = p.get("device_id");
  const shipmentId = p.get("shipment_id");
  if (!imei && !deviceId && !shipmentId) {
    return problem(400, "invalid_parameter", "Filter by device_imei, device_id or shipment_id", requestId);
  }
  const from = parseTime(p.get("from"));
  const to = parseTime(p.get("to"));
  if (from === "invalid" || to === "invalid") {
    return problem(400, "invalid_parameter", "from/to must be epoch ms or ISO timestamps", requestId);
  }
  const provider = p.get("provider");
  const limit = Math.min(Math.max(Number(p.get("limit")) || 100, 1), 500);

  const filter = sql`
    where provider = any(${client.allowed_providers})
      ${imei ? sql`and device_imei = ${imei}` : sql``}
      ${deviceId ? sql`and device_id = ${deviceId}` : sql``}
      ${shipmentId ? sql`and shipment_id = ${shipmentId}` : sql``}
      ${provider ? sql`and provider = ${provider}` : sql``}
      ${from ? sql`and recorded_at >= ${from}` : sql``}
      ${to ? sql`and recorded_at <= ${to}` : sql``}
  `;
  type Row = { px_payload: object; quality_flags: string[] };
  const [sensor, location] = await Promise.all([
    sql<Row[]>`select px_payload, quality_flags from sensor_readings ${filter} order by recorded_at desc limit ${limit}`,
    sql<Row[]>`select px_payload, quality_flags from location_readings ${filter} order by recorded_at desc limit ${limit}`,
  ]);
  const withFlags = (r: Row) => ({ ...r.px_payload, _quality_flags: r.quality_flags });
  return json({ request_id: requestId, sensor: sensor.map(withFlags), location: location.map(withFlags) }, 200, requestId);
});
