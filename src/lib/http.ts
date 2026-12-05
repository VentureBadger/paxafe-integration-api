import { randomUUID } from "node:crypto";
import { authenticate, type ApiClient } from "./auth";
import { getSql, type Sql } from "./db/client";

export interface RequestScope {
  requestId: string;
  sql: Sql;
  client: ApiClient;
  logFields: Record<string, unknown>;
}

export function json(body: unknown, status: number, requestId: string, headers: Record<string, string> = {}) {
  return Response.json(body, { status, headers: { "x-request-id": requestId, "cache-control": "no-store", ...headers } });
}

export function problem(status: number, error: string, message: string, requestId: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  return json({ request_id: requestId, error, message, ...extra }, status, requestId, headers);
}

export function serviceUnavailable(requestId: string) {
  return problem(503, "service_unavailable", "Temporarily unable to process; retry later", requestId, {}, { "retry-after": "5" });
}

export function log(level: "info" | "warn" | "error", msg: string, fields: Record<string, unknown> = {}) {
  const line = JSON.stringify({ level, msg, time: new Date().toISOString(), ...fields });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

function requestIdFrom(req: Request): string {
  const incoming = req.headers.get("x-request-id");
  return incoming && /^[\w.-]{1,100}$/.test(incoming) ? incoming : randomUUID();
}

export function errorFields(err: unknown) {
  const e = err as { code?: unknown; stack?: string };
  return { err: String(err), code: typeof e?.code === "string" ? e.code : undefined, stack: e?.stack };
}

export function authed<Ctx>(name: string, handler: (req: Request, scope: RequestScope, ctx: Ctx) => Promise<Response>) {
  return async (req: Request, ctx?: Ctx): Promise<Response> => {
    const started = Date.now();
    const requestId = requestIdFrom(req);
    const logFields: Record<string, unknown> = {};
    let client: ApiClient | null = null;
    let res: Response;
    try {
      const sql = getSql();
      client = await authenticate(sql, req.headers);
      res = client
        ? await handler(req, { requestId, sql, client, logFields }, ctx as Ctx)
        : problem(401, "unauthorized", "Missing or invalid API key (send X-API-Key)", requestId, {}, { "www-authenticate": 'Bearer realm="paxafe"' });
    } catch (err) {
      log("error", `${name} failed`, { request_id: requestId, ...errorFields(err) });
      res = serviceUnavailable(requestId);
    }
    log(res.status >= 500 ? "error" : res.status >= 400 ? "warn" : "info", name, {
      request_id: requestId,
      method: req.method,
      path: new URL(req.url).pathname,
      status: res.status,
      ms: Date.now() - started,
      client: client?.name ?? null,
      ...logFields,
    });
    return res;
  };
}

