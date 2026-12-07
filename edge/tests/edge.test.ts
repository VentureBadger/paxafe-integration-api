import { afterEach, describe, expect, it, vi } from "vitest";
import { capture, deliver, retryDelay, type Delivery, type Env } from "../src/index";

const KEY = "pxf_local_dev_key";
const KEY_HASH = "0342efb9758f3bdd8efe7d1f18af45ae176a6900e2759d294da1031f83b6a3ee";

function env(send = vi.fn(async () => {})) {
  const deadLetter = vi.fn(async () => {});
  const e = { INGEST: { send }, DEAD_LETTERS: { send: deadLetter }, API_URL: "http://api", EDGE_KEY_HASHES: `other, ${KEY_HASH}` };
  return { send, deadLetter, env: e as unknown as Env };
}

const post = (headers: Record<string, string>, body = "{}", path = "/api/webhook/tive") =>
  new Request(`http://edge${path}`, { method: "POST", headers: { "content-type": "application/json", "x-api-key": KEY, ...headers }, body });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("capture", () => {
  it("queues the raw body and answers 202 with a request id", async () => {
    const { send, env: e } = env();
    const res = await capture(post({ "x-request-id": "abc-1" }, "{not json"), e);
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ request_id: "abc-1", status: "queued", provider: "tive" });
    const body = new TextEncoder().encode("{not json");
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ provider: "tive", body, apiKey: KEY, requestId: "abc-1" }), { contentType: "v8" });
  });

  it.each([
    [{ "x-api-key": "wrong" }, "/api/webhook/tive", 401],
    [{}, "/api/webhook/acme", 404],
    [{ "content-type": "text/plain" }, "/api/webhook/tive", 415],
    [{ "content-length": "200000" }, "/api/webhook/tive", 413],
  ])("refuses %j on %s with %i and queues nothing", async (headers, path, status) => {
    const { send, env: e } = env();
    expect((await capture(post(headers, "{}", path), e)).status).toBe(status);
    expect(send).not.toHaveBeenCalled();
  });

  it("checks the actual size, not only the header", async () => {
    const { send, env: e } = env();
    expect((await capture(post({}, "x".repeat(120_001)), e)).status).toBe(413);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    [`${KEY_HASH} : tive `, 202],
    [`${KEY_HASH}:tive|acme`, 401],
    [`${KEY_HASH}:`, 401],
    [`${KEY_HASH}:tvie`, 401],
  ])("reads the scope %s fail-closed", async (hashes, status) => {
    const e = { INGEST: { send: vi.fn(async () => {}) }, API_URL: "http://api", EDGE_KEY_HASHES: hashes } as unknown as Env;
    expect((await capture(post({}), e)).status).toBe(status);
  });

  it("accepts the same JSON content types as the API", async () => {
    expect((await capture(post({ "content-type": "application/vnd.tive+json" }), env().env)).status).toBe(202);
  });

  it("delivers directly a message that its headers push past the queue's limit", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ status: "accepted" })));
    const { send, env: e } = env();
    const res = await capture(post({ "x-tive-signature": "v".repeat(10_000) }, "x".repeat(119_000)), e);
    expect([res.headers.get("x-ingest-path"), send.mock.calls.length]).toEqual(["direct", 0]);
  });

  it("stops reading a streamed body once it passes the limit", async () => {
    const { send, env: e } = env();
    const stream = new ReadableStream({
      pull(c) {
        c.enqueue(new Uint8Array(50_000));
      },
    });
    const req = new Request("http://edge/api/webhook/tive", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": KEY },
      body: stream,
      duplex: "half",
    } as RequestInit);
    expect((await capture(req, e)).status).toBe(413);
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps the Tive signature and the exact body bytes for the API to verify", async () => {
    const { send, env: e } = env();
    await capture(post({ "x-tive-signature": "t=1,v1=abc" }, "\uFEFF{}"), e);
    const body = new TextEncoder().encode("\uFEFF{}");
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ body, signature: "t=1,v1=abc" }), { contentType: "v8" });
  });

  it("queues bytes that are not valid UTF-8 unchanged", async () => {
    const { send, env: e } = env();
    const raw = new Uint8Array([0x22, 0xff, 0x22]);
    await capture(new Request("http://edge/api/webhook/tive", { method: "POST", headers: { "x-api-key": KEY }, body: raw }), e);
    const queued = (send.mock.calls[0] as unknown as [Delivery])[0];
    const bytes = new Uint8Array(await new Response(queued.body).arrayBuffer());
    expect(bytes).toEqual(raw);
    expect(send.mock.calls[0]).toContainEqual({ contentType: "v8" });
  });

  it("marks a queued delivery", async () => {
    const res = await capture(post({}), env().env);
    expect(res.headers.get("x-ingest-path")).toBe("queued");
  });

  it("delivers directly to the API when the queue refuses the message", async () => {
    const api = vi.fn(async () => Response.json({ status: "accepted" }, { status: 200 }));
    vi.stubGlobal("fetch", api);
    const { env: e } = env(vi.fn(async () => Promise.reject(new Error("queue down"))));
    const res = await capture(post({ "x-request-id": "d1" }, '{"a":1}'), e);
    expect([res.status, res.headers.get("x-ingest-path"), await res.json()]).toEqual([200, "direct", { status: "accepted" }]);
    const [url, init] = api.mock.calls[0] as unknown as [string, RequestInit];
    const body = new TextDecoder().decode(init.body as Uint8Array);
    expect([url, body, (init.headers as Record<string, string>)["x-request-id"]]).toEqual(["http://api/api/webhook/tive", '{"a":1}', "d1"]);
  });

  it("passes the API's answer through unchanged, including a 422 or a 503 with Retry-After", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "service_unavailable" }, { status: 503, headers: { "retry-after": "5" } })));
    const { env: e } = env(vi.fn(async () => Promise.reject(new Error("queue down"))));
    const res = await capture(post({}), e);
    expect([res.status, res.headers.get("retry-after"), res.headers.get("x-ingest-path")]).toEqual([503, "5", "direct"]);
  });

  it("answers 503 when both the queue and the API are down, so the sender retries", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("fetch failed"))));
    const { env: e } = env(vi.fn(async () => Promise.reject(new Error("queue down"))));
    const res = await capture(post({}), e);
    expect([res.status, res.headers.get("retry-after")]).toEqual([503, "5"]);
  });

  it("replaces a request id the API would not accept", async () => {
    const { env: e } = env();
    const body = (await (await capture(post({ "x-request-id": "bad id!" }), e)).json()) as { request_id: string };
    expect(body.request_id).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("deliver", () => {
  const delivery: Delivery = { provider: "tive", body: new TextEncoder().encode("{}"), apiKey: KEY, requestId: "r1", receivedAt: "2026-12-05T00:00:00Z", signature: "t=1,v1=abc" };
  const message = (attempts = 1) => ({ body: delivery, attempts, ack: vi.fn(), retry: vi.fn() }) as unknown as Message<Delivery> & {
    ack: ReturnType<typeof vi.fn>;
    retry: ReturnType<typeof vi.fn>;
  };
  const api = (status: number, headers: Record<string, string> = {}, body: object = { status: "accepted" }) =>
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(body, { status, headers })));
  const noJitter = () => vi.spyOn(Math, "random").mockReturnValue(0);

  it("forwards the body, key and request id to the API, then acks", async () => {
    api(200);
    const m = message();
    await deliver(m, env().env);
    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://api/api/webhook/tive");
    expect(init.headers).toMatchObject({ "x-api-key": KEY, "x-request-id": "r1", "x-tive-signature": "t=1,v1=abc" });
    expect([m.ack.mock.calls.length, m.retry.mock.calls.length]).toEqual([1, 0]);
  });

  it.each([400, 413, 422])("acks a final %i: retrying cannot change the answer", async (status) => {
    api(status);
    const m = message();
    await deliver(m, env().env);
    expect(m.ack).toHaveBeenCalled();
  });

  it("retries a 503 no sooner than the API's Retry-After", async () => {
    noJitter();
    api(503, { "retry-after": "60" });
    const m = message(3);
    await deliver(m, env().env);
    expect(m.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
  });

  it("keeps a short Retry-After from collapsing the backoff", () => {
    noJitter();
    expect(retryDelay(6, "5")).toBe(64);
  });

  it("reads a Retry-After given as a date", () => {
    noJitter();
    expect(retryDelay(1, new Date(Date.now() + 61_000).toUTCString())).toBeGreaterThanOrEqual(60);
  });

  it.each([401, 403])("moves a %i straight to the dead-letter queue instead of retrying it", async (status) => {
    api(status);
    const m = message();
    const e = env();
    await deliver(m, e.env);
    expect([m.ack.mock.calls.length, m.retry.mock.calls.length, e.deadLetter.mock.calls.length]).toEqual([1, 0, 1]);
  });

  it("retries a batch when any item asked to be retried", async () => {
    api(207, {}, { summary: { accepted: 1, error: 1 }, results: [{ status: "accepted" }, { status: "error", retry: true }] });
    const m = message();
    await deliver(m, env().env);
    expect(m.retry).toHaveBeenCalled();
  });

  it("retries a batch whose answer cannot be read", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>oops</html>", { status: 207 })));
    const m = message();
    await deliver(m, env().env);
    expect(m.retry).toHaveBeenCalled();
  });

  it("acks a batch where every item is final", async () => {
    api(207, {}, { results: [{ status: "accepted" }, { status: "rejected" }] });
    const m = message();
    await deliver(m, env().env);
    expect(m.ack).toHaveBeenCalled();
  });

  it("retries with backoff when the API is unreachable", async () => {
    noJitter();
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("fetch failed"))));
    const m = message(4);
    await deliver(m, env().env);
    expect(m.retry).toHaveBeenCalledWith({ delaySeconds: 16 });
  });

  it("caps the backoff at five minutes and spreads retries by up to a quarter", () => {
    noJitter();
    expect([retryDelay(1, null), retryDelay(12, null), retryDelay(1, "999")]).toEqual([2, 300, 300]);
    vi.spyOn(Math, "random").mockReturnValue(0.99);
    expect(retryDelay(12, null)).toBe(374);
  });
});
