export interface Env {
  INGEST: Queue<Delivery>;
  API_URL: string;
  EDGE_KEY_HASHES: string;
}

export interface Delivery {
  provider: string;
  body: string;
  apiKey: string;
  requestId: string;
  receivedAt: string;
}

const PROVIDERS = new Set(["tive", "elpro"]);
const MAX_BODY_BYTES = 120_000;
const MAX_RETRY_DELAY_S = 300;
const REQUEST_ID = /^[\w.-]{1,100}$/;

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function log(level: "info" | "warn" | "error", msg: string, fields: Record<string, unknown>) {
  console.log(JSON.stringify({ level, msg, ...fields }));
}

function postToApi(env: Env, d: Pick<Delivery, "provider" | "body" | "apiKey" | "requestId">) {
  return fetch(`${env.API_URL}/api/webhook/${d.provider}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": d.apiKey, "x-request-id": d.requestId },
    body: d.body,
  });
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

  const key = req.headers.get("x-api-key") ?? "";
  const allowed = env.EDGE_KEY_HASHES.split(",").map((h) => h.trim().toLowerCase());
  if (!key || !allowed.includes(await sha256Hex(key))) return fail(401, "unauthorized", "Missing or invalid X-API-Key");
  if (!PROVIDERS.has(provider)) return fail(404, "unknown_provider", `Known providers: ${[...PROVIDERS].join(", ")}`);
  if (!/^application\/json\b/i.test(req.headers.get("content-type") ?? "")) {
    return fail(415, "unsupported_media_type", "Content-Type must be application/json");
  }
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) {
    return fail(413, "payload_too_large", `Body must be at most ${MAX_BODY_BYTES} bytes`);
  }
  const body = await req.text();
  if (new TextEncoder().encode(body).length > MAX_BODY_BYTES) {
    return fail(413, "payload_too_large", `Body must be at most ${MAX_BODY_BYTES} bytes`);
  }

  try {
    await env.INGEST.send({ provider, body, apiKey: key, requestId, receivedAt: new Date().toISOString() });
  } catch (err) {
    log("warn", "enqueue failed, delivering directly", { request_id: requestId, provider, error: String(err) });
    return deliverDirectly(env, { provider, body, apiKey: key, requestId });
  }
  log("info", "queued", { request_id: requestId, provider, bytes: body.length });
  return reply(202, { request_id: requestId, status: "queued", provider }, { "x-request-id": requestId, "x-ingest-path": "queued" });
}

async function deliverDirectly(env: Env, d: Pick<Delivery, "provider" | "body" | "apiKey" | "requestId">): Promise<Response> {
  try {
    const res = await postToApi(env, d);
    return new Response(res.body, {
      status: res.status,
      headers: {
        "content-type": res.headers.get("content-type") ?? "application/json",
        "cache-control": "no-store",
        "x-request-id": d.requestId,
        "x-ingest-path": "direct",
        ...(res.headers.get("retry-after") ? { "retry-after": res.headers.get("retry-after")! } : {}),
      },
    });
  } catch (err) {
    log("error", "queue and API both unavailable", { request_id: d.requestId, provider: d.provider, error: String(err) });
    return reply(503, { request_id: d.requestId, error: "service_unavailable", message: "Could not queue or deliver the delivery" }, {
      "retry-after": "5",
      "x-request-id": d.requestId,
    });
  }
}

export function isRetryable(status: number) {
  return status >= 500 || status === 408 || status === 429;
}

export function retryDelay(attempts: number, retryAfter: string | null) {
  const hinted = Number(retryAfter);
  return Math.min(Number.isFinite(hinted) && hinted > 0 ? hinted : 2 ** attempts, MAX_RETRY_DELAY_S);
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
  const outcome = (await res.json().catch(() => null)) as { status?: string; error?: string } | null;
  const result = { ...fields, http_status: res.status, status: outcome?.status ?? outcome?.error };
  if (isRetryable(res.status)) {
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
