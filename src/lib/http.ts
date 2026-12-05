import { randomUUID } from "node:crypto";
import { authenticate, type ApiClient } from "./auth";
import { getSql, type Sql } from "./db/client";

export function requestIdFrom(req: Request): string {
  const incoming = req.headers.get("x-request-id");
  return incoming && /^[\w.-]{1,100}$/.test(incoming) ? incoming : randomUUID();
}

export function json(body: unknown, status: number, requestId: string, extraHeaders: Record<string, string> = {}) {
  return Response.json(body, {
    status,
    headers: { "x-request-id": requestId, "cache-control": "no-store", ...extraHeaders },
  });
}

export function problem(status: number, error: string, message: string, requestId: string, extra: Record<string, unknown> = {}) {
  return json({ request_id: requestId, error, message, ...extra }, status, requestId);
}

export function log(level: "info" | "warn" | "error", msg: string, fields: Record<string, unknown> = {}) {
  const line = JSON.stringify({ level, msg, time: new Date().toISOString(), ...fields });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

export class ServiceUnavailable extends Error {}

/** Resolve the DB + authenticated client, or produce the error response to return. */
export async function withAuth(
  req: Request,
  requestId: string,
): Promise<{ sql: Sql; client: ApiClient } | { response: Response }> {
  let sql: Sql;
  try {
    sql = getSql();
  } catch (err) {
    log("error", "database not configured", { request_id: requestId, err: String(err) });
    return { response: problem(503, "service_unavailable", "Database is not configured", requestId) };
  }
  try {
    const client = await authenticate(sql, req.headers);
    if (!client) {
      return {
        response: json(
          { request_id: requestId, error: "unauthorized", message: "Missing or invalid API key (send X-API-Key)" },
          401,
          requestId,
          { "www-authenticate": 'Bearer realm="paxafe"' },
        ),
      };
    }
    return { sql, client };
  } catch (err) {
    log("error", "auth lookup failed", { request_id: requestId, err: String(err) });
    return {
      response: json(
        { request_id: requestId, error: "service_unavailable", message: "Temporarily unable to process; retry later" },
        503,
        requestId,
        { "retry-after": "5" },
      ),
    };
  }
}
