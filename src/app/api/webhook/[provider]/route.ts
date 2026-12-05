import { authed, json, log, problem } from "@/lib/http";
import { httpStatusFor, ingestPayload, recordUnparseableBody } from "@/lib/ingest";
import { ADAPTERS, adapterForSlug } from "@/lib/providers";

export const maxDuration = 30;

const MAX_BODY_BYTES = 256 * 1024;
const MAX_BATCH_SIZE = 100;
const MAX_JSON_DEPTH = 32;

function structureProblem(value: unknown, depth = 0): string | null {
  if (depth > MAX_JSON_DEPTH) return `JSON is nested deeper than ${MAX_JSON_DEPTH} levels`;
  if (typeof value === "string") return value.includes("\0") ? "Strings may not contain U+0000" : null;
  if (value === null || typeof value !== "object") return null;
  for (const [key, child] of Object.entries(value)) {
    const found = key.includes("\0") ? "Keys may not contain U+0000" : structureProblem(child, depth + 1);
    if (found) return found;
  }
  return null;
}

function parseBody(body: string): { value: unknown } | { error: string } {
  try {
    const value: unknown = JSON.parse(body);
    const error = structureProblem(value);
    return error ? { error } : { value };
  } catch (err) {
    return { error: `Body is not valid JSON: ${(err as Error).message}` };
  }
}

export const POST = authed("webhook", async (req, { requestId, sql, client }, ctx: { params: Promise<{ provider: string }> }) => {
  const started = Date.now();
  const { provider: slug } = await ctx.params;
  const adapter = adapterForSlug(slug);
  if (!adapter) {
    return problem(404, "unknown_provider", `No adapter for "${slug}"`, requestId, { providers: ADAPTERS.map((a) => a.slug) });
  }
  if (!client.allowed_providers.includes(adapter.provider)) {
    log("warn", "provider not allowed for key", { request_id: requestId, client: client.name, provider: adapter.provider });
    return problem(403, "forbidden", `This API key may not post ${adapter.provider} data`, requestId);
  }

  const contentType = req.headers.get("content-type") ?? "";
  if (contentType && !/^application\/(.+\+)?json\b/i.test(contentType)) {
    return problem(415, "unsupported_media_type", "Content-Type must be application/json", requestId);
  }
  const tooLarge = () => problem(413, "payload_too_large", `Body exceeds ${MAX_BODY_BYTES} bytes`, requestId);
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return tooLarge();
  const body = await req.text();
  if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES) return tooLarge();

  const ingestCtx = { requestId, apiClientId: client.id };
  const parsed = parseBody(body);
  if ("error" in parsed) {
    const eventId = await recordUnparseableBody(sql, adapter.provider, body, ingestCtx, parsed.error).catch((err) => {
      log("error", "failed to record unparseable body", { request_id: requestId, err: String(err) });
      return undefined;
    });
    return problem(400, "invalid_json", parsed.error, requestId, eventId ? { event_id: eventId } : {});
  }

  if (!Array.isArray(parsed.value)) {
    const result = await ingestPayload(sql, adapter, parsed.value, ingestCtx);
    log(result.status === "rejected" ? "warn" : "info", "payload ingested", {
      request_id: requestId,
      provider: adapter.provider,
      client: client.name,
      event_id: result.event_id,
      status: result.status,
      readings: result.readings.length,
      issue_codes: [...new Set(result.issues.map((i) => i.code))],
      ms: Date.now() - started,
    });
    return json(result, httpStatusFor(result.status), requestId);
  }

  if (parsed.value.length === 0 || parsed.value.length > MAX_BATCH_SIZE) {
    return problem(400, "invalid_batch", `A batch must contain 1-${MAX_BATCH_SIZE} payloads`, requestId);
  }
  const results = [];
  for (const [i, item] of parsed.value.entries()) {
    const itemRequestId = `${requestId}:${i}`;
    try {
      results.push(await ingestPayload(sql, adapter, item, { ...ingestCtx, requestId: itemRequestId }));
    } catch (err) {
      log("error", "batch item failed", { request_id: itemRequestId, err: String(err) });
      results.push({ request_id: itemRequestId, status: "error" as const, error: "service_unavailable", retry: true });
    }
  }
  const summary: Record<string, number> = {};
  for (const r of results) summary[r.status] = (summary[r.status] ?? 0) + 1;
  log("info", "batch ingested", { request_id: requestId, provider: adapter.provider, client: client.name, summary, ms: Date.now() - started });
  return json({ request_id: requestId, count: results.length, summary, results }, 207, requestId);
});
