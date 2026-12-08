export interface Env {
  INGEST: Queue<Delivery>;
  DEAD_LETTERS: Queue<Delivery>;
  API_URL: string;
  EDGE_KEY_HASHES: string;
}

export interface Delivery {
  provider: string;
  body: Uint8Array;
  apiKey: string;
  requestId: string;
  receivedAt: string;
  signature?: string;
}

interface Outcome {
  status?: string;
  error?: string;
  summary?: Record<string, number>;
  results?: { retry?: boolean }[];
}

const PROVIDERS = new Set(["tive"]);
const MAX_BODY_BYTES = 120_000;
const MAX_MESSAGE_BYTES = 128_000;
const MAX_RETRY_DELAY_S = 300;
const REQUEST_ID = /^[\w.-]{1,100}$/;

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function log(level: "info" | "warn" | "error", msg: string, fields: Record<string, unknown>) {
  console.log(JSON.stringify({ level, msg, ...fields }));
}

type Outbound = Omit<Delivery, "receivedAt">;

function postToApi(env: Env, d: Outbound) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-api-key": d.apiKey,
    "x-request-id": d.requestId,
  };
  if (d.signature) headers["x-tive-signature"] = d.signature;
  return fetch(`${env.API_URL}/api/webhook/${d.provider}`, { method: "POST", headers, body: d.body });
}

function scopeFor(env: Env, hash: string): string[] | undefined {
  for (const entry of env.EDGE_KEY_HASHES.split(",")) {
    const [h, scope] = entry.split(":").map((s) => s.trim().toLowerCase());
    if (h !== hash) continue;
    if (scope === undefined) return [];
    const providers = scope.split("|").map((p) => p.trim());
    if (providers.every((p) => PROVIDERS.has(p))) return providers;
    log("error", "invalid key scope, refusing the key", { scope });
    return undefined;
  }
}

async function readCapped(req: Request): Promise<Uint8Array | null> {
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (req.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function reply(status: number, body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });
}

export async function capture(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  if (req.method === "GET" && url.pathname === "/health") return reply(200, { status: "ok" });

  const incoming = req.headers.get("x-request-id") ?? "";
  const requestId = REQUEST_ID.test(incoming) ? incoming : crypto.randomUUID();
  const fail = (status: number, error: string, message: string) =>
    reply(status, { request_id: requestId, error, message }, { "x-request-id": requestId });

  const provider = url.pathname.match(/^\/api\/webhook\/([a-z]+)$/)?.[1];
  if (req.method !== "POST" || !provider) return fail(404, "not_found", "POST /api/webhook/{provider}");

  const header = req.headers.get("x-api-key") ?? "";
  const key = header.trim();
  let scope: string[] | undefined;
  if (key) scope = scopeFor(env, await sha256Hex(key));
  if (!scope) return fail(401, "unauthorized", "Missing or invalid X-API-Key");
  if (!PROVIDERS.has(provider)) return fail(404, "unknown_provider", `Known providers: ${[...PROVIDERS].join(", ")}`);
  if (scope.length && !scope.includes(provider)) return fail(403, "forbidden", `This key may not post to ${provider}`);
  const contentType = req.headers.get("content-type");
  if (contentType && !/^application\/(.+\+)?json\b/i.test(contentType)) {
    return fail(415, "unsupported_media_type", "Content-Type must be application/json");
  }
  const body = await readCapped(req);
  if (body === null) return fail(413, "payload_too_large", `Body must be at most ${MAX_BODY_BYTES} bytes`);

  const signature = req.headers.get("x-tive-signature") ?? undefined;
  const message: Delivery = { provider, body, apiKey: key, requestId, receivedAt: new Date().toISOString(), signature };
  const metadata = JSON.stringify({ ...message, body: "" });
  const bytes = new TextEncoder().encode(metadata).byteLength + body.byteLength;
  if (bytes > MAX_MESSAGE_BYTES) {
    log("info", "too large for the queue, delivering directly", { request_id: requestId, provider, bytes });
    return deliverDirectly(env, message);
  }
  try {
    await env.INGEST.send(message, { contentType: "v8" });
  } catch (err) {
    log("warn", "enqueue failed, delivering directly", { request_id: requestId, provider, error: String(err) });
    return deliverDirectly(env, message);
  }
  log("info", "queued", { request_id: requestId, provider, bytes });
  return reply(202, { request_id: requestId, status: "queued", provider }, { "x-request-id": requestId, "x-ingest-path": "queued" });
}

async function deliverDirectly(env: Env, d: Outbound): Promise<Response> {
  try {
    const api = await postToApi(env, d);
    const res = new Response(api.body, api);
    res.headers.set("cache-control", "no-store");
    res.headers.set("x-request-id", d.requestId);
    res.headers.set("x-ingest-path", "direct");
    return res;
  } catch (err) {
    log("error", "queue and API both unavailable", { request_id: d.requestId, provider: d.provider, error: String(err) });
    return reply(503, { request_id: d.requestId, error: "service_unavailable", message: "Could not queue or deliver the delivery" }, {
      "retry-after": "5",
      "x-request-id": d.requestId,
    });
  }
}

function isRetryable(status: number, outcome: Outcome | null) {
  if (status === 207) {
    const results = outcome?.results;
    if (!results) return true;
    return results.some((r) => r.retry);
  }
  return status >= 500 || [408, 429].includes(status);
}

function retryAfterSeconds(retryAfter: string | null) {
  if (!retryAfter) return 0;
  const seconds = Number(retryAfter);
  if (seconds) return seconds;
  const date = Date.parse(retryAfter);
  if (Number.isNaN(date)) return 0;
  return (date - Date.now()) / 1000;
}

export function retryDelay(attempts: number, retryAfter: string | null) {
  const backoff = Math.max(retryAfterSeconds(retryAfter), 2 ** attempts);
  const capped = Math.min(backoff, MAX_RETRY_DELAY_S);
  const jitter = 1 + Math.random() / 4;
  return Math.round(capped * jitter);
}

function outcomeLabel(outcome: Outcome | null) {
  if (outcome?.status) return outcome.status;
  if (outcome?.error) return outcome.error;
  return outcome?.summary;
}

export async function deliver(message: Message<Delivery>, env: Env): Promise<void> {
  const d = message.body;
  const fields = { request_id: d.requestId, provider: d.provider, attempts: message.attempts, received_at: d.receivedAt };
  let res: Response;
  try {
    res = await postToApi(env, d);
  } catch (err) {
    log("warn", "api unreachable, will retry", { ...fields, error: String(err) });
    message.retry({ delaySeconds: retryDelay(message.attempts, null) });
    return;
  }
  const outcome = (await res.json().catch(() => null)) as Outcome | null;
  const result = { ...fields, http_status: res.status, status: outcomeLabel(outcome) };
  if (res.status === 401 || res.status === 403) {
    log("error", "api refused the key or signature, moved to the dead-letter queue", result);
    await env.DEAD_LETTERS.send(d, { contentType: "v8" });
    message.ack();
  } else if (isRetryable(res.status, outcome)) {
    log("warn", "api failed, will retry", result);
    message.retry({ delaySeconds: retryDelay(message.attempts, res.headers.get("retry-after")) });
  } else {
    log(res.status >= 400 ? "warn" : "info", "delivered", result);
    message.ack();
  }
}

export default {
  fetch: capture,
  async queue(batch: MessageBatch<Delivery>, env: Env) {
    await Promise.all(batch.messages.map((message) => deliver(message, env)));
  },
} satisfies ExportedHandler<Env, Delivery>;
