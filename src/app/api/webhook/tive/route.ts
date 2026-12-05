import { httpStatusFor, ingestTivePayload, recordUnparseableBody, type IngestResponse } from "@/lib/ingest";
import { json, log, problem, requestIdFrom, withAuth } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

/** A Tive reading is ~2 KB; anything far beyond that is not a legitimate payload. */
const MAX_BODY_BYTES = 256 * 1024;
const MAX_BATCH_SIZE = 100;

/**
 * POST /api/webhook/tive
 *
 * Body: one Tive payload (object) or a batch (array of up to 100 payloads).
 *
 * Responses (single payload):
 *   200 accepted | partial | duplicate  -> stored (or already stored); do not retry
 *   422 rejected                        -> payload unusable; raw payload kept for audit; do not retry
 *   400 / 413 / 415                     -> malformed request
 *   401                                 -> bad API key
 *   503                                 -> transient failure (DB); safe to retry, processing is idempotent
 * Batch: 207 with one result per item, in order.
 */
export async function POST(req: Request) {
  const requestId = requestIdFrom(req);
  const started = Date.now();

  const auth = await withAuth(req, requestId);
  if ("response" in auth) return auth.response;
  const { sql, client } = auth;
  const ctx = { requestId, apiClientId: client.id };

  const contentType = req.headers.get("content-type") ?? "";
  if (contentType && !/^application\/(.+\+)?json\b/i.test(contentType)) {
    return problem(415, "unsupported_media_type", "Content-Type must be application/json", requestId);
  }

  const declared = Number(req.headers.get("content-length") ?? 0);
  if (declared > MAX_BODY_BYTES) {
    return problem(413, "payload_too_large", `Body exceeds ${MAX_BODY_BYTES} bytes`, requestId);
  }
  const body = await req.text();
  if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES) {
    return problem(413, "payload_too_large", `Body exceeds ${MAX_BODY_BYTES} bytes`, requestId);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch (err) {
    const message = `Body is not valid JSON: ${(err as Error).message}`;
    let eventId: string | undefined;
    try {
      eventId = await recordUnparseableBody(sql, body, ctx, message);
    } catch (logErr) {
      log("error", "failed to record unparseable body", { request_id: requestId, err: String(logErr) });
    }
    return problem(400, "invalid_json", message, requestId, eventId ? { event_id: eventId } : {});
  }

  try {
    if (Array.isArray(parsed)) {
      if (parsed.length === 0 || parsed.length > MAX_BATCH_SIZE) {
        return problem(400, "invalid_batch", `A batch must contain 1-${MAX_BATCH_SIZE} payloads`, requestId);
      }
      // Each item is its own transaction: one bad reading must not sink the batch.
      const results: IngestResponse[] = [];
      for (const [i, item] of parsed.entries()) {
        results.push(await ingestTivePayload(sql, item, { ...ctx, requestId: `${requestId}:${i}` }));
      }
      const summary = results.reduce<Record<string, number>>((acc, r) => {
        acc[r.status] = (acc[r.status] ?? 0) + 1;
        return acc;
      }, {});
      log("info", "tive batch ingested", { request_id: requestId, client: client.name, count: results.length, summary, ms: Date.now() - started });
      return json({ request_id: requestId, count: results.length, summary, results }, 207, requestId);
    }

    const result = await ingestTivePayload(sql, parsed, ctx);
    log(result.status === "rejected" ? "warn" : "info", "tive payload ingested", {
      request_id: requestId,
      client: client.name,
      event_id: result.event_id,
      status: result.status,
      device_imei: result.sensor.data?.device_imei ?? null,
      issue_codes: result.issues.map((i) => i.code),
      ms: Date.now() - started,
    });
    return json(result, httpStatusFor(result.status), requestId);
  } catch (err) {
    // Nothing was committed (single transaction), so the sender can safely retry.
    log("error", "ingest failed", { request_id: requestId, err: String(err), stack: (err as Error).stack });
    return json(
      { request_id: requestId, error: "service_unavailable", message: "Temporarily unable to process; retry later" },
      503,
      requestId,
      { "retry-after": "5" },
    );
  }
}
