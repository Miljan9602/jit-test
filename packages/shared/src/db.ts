import pg from "pg";
import { env } from "./config.ts";

/* numeric(78,0) and numeric(38,10) must not become JS floats */
pg.types.setTypeParser(1700, (v: string) => v);            // numeric -> string
pg.types.setTypeParser(20, (v: string) => Number(v));      // int8 -> number (safe at our scale)

/**
 * One env reader, one default. This used to duplicate config.ts's `defaultDatabaseUrl` and read
 * `process.env.DATABASE_URL` directly, which meant the single most important variable in the file
 * was the one variable that never went through the Zod schema — and two copies of the Homebrew
 * fallback that could silently drift apart.
 */
export const DATABASE_URL = env().databaseUrl;

export const pool = new pg.Pool({
  connectionString: DATABASE_URL,
  max: env().PG_POOL_MAX,
  idleTimeoutMillis: 30_000,
  /* Managed Postgres (Heroku, RDS) presents a cert signed by its own CA. Verifying it would need
     the provider's root bundle shipped with the app; `rejectUnauthorized: false` keeps the
     transport encrypted while skipping chain verification, which is the documented posture for
     Heroku Postgres. A local socket needs no TLS at all. */
  ...(env().databaseSsl ? { ssl: { rejectUnauthorized: false } } : {}),
});

export type Q = pg.Pool | pg.PoolClient;

/** A value that can be bound as a SQL parameter. Deliberately not `any`. */
export type Param = string | number | boolean | Date | Buffer | null | undefined | readonly string[];

/**
 * Raw SQL rows are the one place `any` used to leak into the typed core: `q<any>` made every
 * downstream `.foo` unchecked, so a renamed column or a numeric-as-string surfaced as NaN three
 * layers away instead of as a type error here. Callers name the row shape; this function does not
 * guess it. Postgres still returns what it returns — the type is a claim about the SELECT list,
 * which is why the shape is written next to the query it belongs to.
 */
export async function q<T>(sql: string, params: Param[] = [], client: Q = pool): Promise<T[]> {
  const r = await client.query(sql, params as unknown[]);
  return r.rows as T[];
}

export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("begin");
    const out = await fn(c);
    await c.query("commit");
    return out;
  } catch (e) {
    await c.query("rollback").catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

/**
 * Fail loudly and actionably at boot instead of listening on a port and serving
 * 500s, or dying with a stack trace nobody reads.
 */
export async function preflight(who: string, opts: { requireMigrations?: boolean } = {}) {
  const safe = DATABASE_URL.replace(/:[^:@/]*@/, ":***@");
  try {
    const c = await pool.connect();
    try {
      type PreflightRow = { db: string; user: string; migrated: string | null };
      const [row] = (await c.query<PreflightRow>(
        `select current_database() as db, current_user as "user",
                to_regclass('public._migration') as migrated`)).rows;
      if (!row) throw new Error("preflight query returned no rows");
      if (opts.requireMigrations !== false && !row.migrated) {
        console.error(
          `\n[${who}] database "${row.db}" has no schema yet.\n` +
          `  fix:  pnpm migrate\n`);
        process.exit(1);
      }
      console.log(`[${who}] db ok · ${row.db} as ${row.user}`);
    } finally { c.release(); }
  } catch (e: unknown) {
    const err = e as { message?: unknown; code?: unknown };
    const msg = typeof err.message === "string" ? err.message : String(e);
    let fix: string;
    if (err.code === "ECONNREFUSED" || msg.includes("ECONNREFUSED")) {
      fix = "postgres is not running.\n" +
            "  fix:  brew services start postgresql@16      (macOS)\n" +
            "        sudo systemctl start postgresql        (linux)";
    } else if (/role .* does not exist/i.test(msg)) {
      const user = process.env.USER ?? "$(whoami)";   // only to print an actionable fix
      fix = `the role in DATABASE_URL does not exist.\n` +
            `  fix:  echo "DATABASE_URL=postgres://${user}@127.0.0.1:5432/jitswap" >> .env`;
    } else if (/database .* does not exist/i.test(msg)) {
      fix = "the database does not exist.\n  fix:  createdb jitswap && pnpm migrate";
    } else if (/password authentication failed/i.test(msg)) {
      fix = "wrong password.\n  fix:  put a working URL in .env as DATABASE_URL";
    } else {
      fix = "unexpected connection error (raw message above).";
    }
    console.error(`\n[${who}] cannot reach the database.\n  url:  ${safe}\n  err:  ${msg}\n  ${fix}\n`);
    process.exit(1);
  }
}

/* ------------------------------------------------------------ bytea <-> hex */
export const hexToBytea = (h: string) => Buffer.from(h.replace(/^0x/, ""), "hex");
export const byteaToHex = (b: Buffer | string | null): string =>
  b == null ? "" : typeof b === "string"
    ? (b.startsWith("\\x") ? "0x" + b.slice(2) : b)
    : "0x" + b.toString("hex");

/* ------------------------------------------------------------------- meta */
export async function getMeta<T>(k: string, client: Q = pool): Promise<T | null> {
  const r = await q<{ v: T }>("select v from meta where k=$1", [k], client);
  return r[0]?.v ?? null;
}
export async function setMeta(k: string, v: unknown, client: Q = pool) {
  await q(
    "insert into meta(k,v) values($1,$2) on conflict (k) do update set v=excluded.v",
    [k, JSON.stringify(v)],
    client,
  );
}
