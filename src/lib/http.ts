import { randomUUID } from "node:crypto";
import { authenticate, type ApiClient } from "./auth";
import { getSql, type Sql } from "./db/client";

export interface RequestScope {
  requestId: string;
  sql: Sql;
  client: ApiClient;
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

export function authed<Ctx>(name: string, handler: (req: Request, scope: RequestScope, ctx: Ctx) => Promise<Response>) {
  return async (req: Request, ctx?: Ctx): Promise<Response> => {
    const requestId = requestIdFrom(req);
    try {
      const sql = getSql();
      const client = await authenticate(sql, req.headers);
      if (!client) {
        return problem(401, "unauthorized", "Missing or invalid API key (send X-API-Key)", requestId, {}, { "www-authenticate": 'Bearer realm="paxafe"' });
      }
      return await handler(req, { requestId, sql, client }, ctx as Ctx);
    } catch (err) {
      log("error", `${name} failed`, { request_id: requestId, err: String(err), stack: (err as Error).stack });
      return serviceUnavailable(requestId);
    }
  };
}
