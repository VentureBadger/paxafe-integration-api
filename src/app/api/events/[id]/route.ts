import { authed, json, problem } from "@/lib/http";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const GET = authed("event query", async (_req, { requestId, sql, client }, ctx: { params: Promise<{ id: string }> }) => {
  const { id } = await ctx.params;
  if (!UUID.test(id)) return problem(400, "invalid_parameter", "id must be a UUID", requestId);

  const [event] = await sql`
    select id, received_at, request_id, provider, status, device_imei, device_name, account_id, shipment_id, reading_at,
           issues, duplicate_of, processing_ms, transform_version, reprocessed_at, raw_payload, raw_body
    from ingest_events where id = ${id} and provider = any(${client.allowed_providers})
  `;
  if (!event) return problem(404, "not_found", "No such event", requestId);
  const [sensor, location] = await Promise.all([
    sql`select px_payload, quality_flags, probe_temperature_c, extras, transform_version from sensor_readings where event_id = ${id} order by recorded_at`,
    sql`select px_payload, quality_flags, transform_version from location_readings where event_id = ${id} order by recorded_at`,
  ]);
  return json(
    {
      request_id: requestId,
      event,
      sensor: sensor.map((r) => ({
        ...r.px_payload,
        _quality_flags: r.quality_flags,
        _probe_temperature: r.probe_temperature_c === null ? null : Number(r.probe_temperature_c),
        _extras: r.extras,
        _transform_version: r.transform_version,
      })),
      location: location.map((r) => ({ ...r.px_payload, _quality_flags: r.quality_flags, _transform_version: r.transform_version })),
    },
    200,
    requestId,
  );
});
