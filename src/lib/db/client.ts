import postgres from "postgres";

export type Sql = postgres.Sql;

const LOCAL_HOST = /@(localhost|127\.0\.0\.1|host\.docker\.internal|postgres)[:/]/;

export function connect(url: string, options: postgres.Options<Record<string, never>> = {}): Sql {
  return postgres(url, {
    // Supabase's transaction pooler (port 6543) cannot hold prepared statements.
    prepare: false,
    ssl: LOCAL_HOST.test(url) ? false : "require",
    onnotice: () => {},
    ...options,
  });
}

let pool: Sql | undefined;

export function getSql(): Sql {
  if (pool) return pool;
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  pool = connect(url, { max: Number(process.env.DB_POOL_MAX ?? 3), idle_timeout: 20, connect_timeout: 10 });
  return pool;
}

export async function inTransaction<T>(sql: Sql, work: (tx: Sql) => Promise<T>): Promise<T> {
  // postgres.js types the transaction handle without its call signature; at runtime it is a full Sql.
  return sql.begin((tx) => work(tx as unknown as Sql)) as Promise<T>;
}
