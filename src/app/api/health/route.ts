import { getSql } from "@/lib/db/client";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Unauthenticated liveness + DB readiness probe. Reveals nothing beyond up/down. */
export async function GET() {
  const started = Date.now();
  try {
    await getSql()`select 1`;
    return Response.json(
      { status: "ok", database: "ok", latency_ms: Date.now() - started, version: process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7) ?? "local" },
      { headers: { "cache-control": "no-store" } },
    );
  } catch {
    return Response.json({ status: "degraded", database: "unreachable" }, { status: 503, headers: { "cache-control": "no-store" } });
  }
}
