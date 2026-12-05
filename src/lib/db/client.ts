import postgres from "postgres";

export type Sql = postgres.Sql;

let sql: Sql | undefined;

function isLocal(url: string) {
  return /@(localhost|127\.0\.0\.1|host\.docker\.internal|postgres)[:/]/.test(url);
}

/**
 * Lazily created, module-scoped pool, reused across invocations of a warm
 * serverless instance.
 *
 * On Vercel, DATABASE_URL should point at Supabase's transaction pooler
 * (port 6543). Many short-lived function instances then share a small number
 * of real Postgres connections. Transaction pooling does not support
 * prepared statements, hence prepare: false.
 */
export function getSql(): Sql {
  if (sql) return sql;
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  sql = postgres(url, {
    prepare: false,
    max: Number(process.env.DB_POOL_MAX ?? 3),
    idle_timeout: 20,
    connect_timeout: 10,
    ssl: isLocal(url) ? false : "require",
    onnotice: () => {},
  });
  return sql;
}
