import { getSql } from "@/lib/db/client";

export async function GET() {
  const headers = { "cache-control": "no-store" };
  try {
    await getSql()`select 1`;
    return Response.json({ status: "ok", database: "ok" }, { headers });
  } catch {
    return Response.json({ status: "degraded", database: "unreachable" }, { status: 503, headers });
  }
}
