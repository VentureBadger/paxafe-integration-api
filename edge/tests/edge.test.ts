import { afterEach, describe, expect, it, vi } from "vitest";
import { capture, deliver, retryDelay, type Delivery, type Env } from "../src/index";

const KEY = "pxf_local_dev_key";
const KEY_HASH = "0342efb9758f3bdd8efe7d1f18af45ae176a6900e2759d294da1031f83b6a3ee";

function env(send = vi.fn(async () => {})) {
  return { send, env: { INGEST: { send }, API_URL: "http://api", EDGE_KEY_HASHES: `other, ${KEY_HASH}` } as unknown as Env };
}

const post = (headers: Record<string, string>, body = "{}", path = "/api/webhook/tive") =>
  new Request(`http://edge${path}`, { method: "POST", headers: { "content-type": "application/json", "x-api-key": KEY, ...headers }, body });

afterEach(() => vi.unstubAllGlobals());

describe("capture", () => {
  it("queues the raw body and answers 202 with a request id", async () => {
    const { send, env: e } = env();
    const res = await capture(post({ "x-request-id": "abc-1" }, "{not json"), e);
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ request_id: "abc-1", status: "queued", provider: "tive" });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ provider: "tive", body: "{not json", apiKey: KEY, requestId: "abc-1" }));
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
    expect([url, init.body, (init.headers as Record<string, string>)["x-request-id"]]).toEqual(["http://api/api/webhook/tive", '{"a":1}', "d1"]);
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
  const delivery: Delivery = { provider: "elpro", body: "{}", apiKey: KEY, requestId: "r1", receivedAt: "2026-12-05T00:00:00Z" };
  const message = (attempts = 1) => ({ body: delivery, attempts, ack: vi.fn(), retry: vi.fn() }) as unknown as Message<Delivery> & {
    ack: ReturnType<typeof vi.fn>;
    retry: ReturnType<typeof vi.fn>;
  };
  const api = (status: number, headers: Record<string, string> = {}) =>
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ status: "accepted" }, { status, headers })));

  it("forwards the body, key and request id to the API, then acks", async () => {
    api(200);
    const m = message();
    await deliver(m, env().env);
    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://api/api/webhook/elpro");
    expect(init.headers).toMatchObject({ "x-api-key": KEY, "x-request-id": "r1" });
    expect([m.ack.mock.calls.length, m.retry.mock.calls.length]).toEqual([1, 0]);
  });

  it.each([400, 401, 422])("acks a final %i: retrying cannot change the answer", async (status) => {
    api(status);
    const m = message();
    await deliver(m, env().env);
    expect(m.ack).toHaveBeenCalled();
  });

  it("retries a 503 after the API's Retry-After", async () => {
    api(503, { "retry-after": "5" });
    const m = message(3);
    await deliver(m, env().env);
    expect(m.retry).toHaveBeenCalledWith({ delaySeconds: 5 });
  });

  it("retries with backoff when the API is unreachable", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("fetch failed"))));
    const m = message(4);
    await deliver(m, env().env);
    expect(m.retry).toHaveBeenCalledWith({ delaySeconds: 16 });
  });

  it("caps the backoff at five minutes", () => {
    expect([retryDelay(1, null), retryDelay(12, null), retryDelay(1, "999")]).toEqual([2, 300, 300]);
  });
});
