/**
 * The single env reader. Nothing else in the codebase may touch `process.env`.
 *
 * Two reasons this is one file. First, a money-adjacent service must fail at boot on bad config,
 * not at 3am on the one code path that reads it — the schema below turns `LOG_RANGE=abc` into an
 * immediate, legible exit instead of a `NaN` block range that quietly asks the node for nothing.
 * Second, scattered `process.env` reads at module scope were only working by accident of import
 * order (dotenv is loaded as a side effect of importing db.ts); one reader removes that coupling.
 */
import { config as loadDotenv } from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

loadDotenv({ path: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../.env"), quiet: true });

/**
 * A credential that cannot accidentally stringify.
 *
 * `#value` is a true private field: not enumerable, not spreadable, invisible to JSON.stringify
 * and to util.inspect. Redaction in the logger is a backstop; this is the actual control.
 */
export class Secret {
  readonly #value: string;
  constructor(value: string) { this.#value = value; }
  get value(): string { return this.#value; }
  toString(): string { return "[redacted]"; }
  toJSON(): string { return "[redacted]"; }
  [Symbol.for("nodejs.util.inspect.custom")](): string { return "[redacted]"; }
}

const intFromEnv = (fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER) =>
  z.coerce.number().int().min(min).max(max).default(fallback);

const boolFromEnv = (fallback: boolean) =>
  z.preprocess((v) => (typeof v === "string" ? /^(1|true|yes|on)$/i.test(v) : fallback), z.boolean());

const EnvSchema = z.object({
  DATABASE_URL: z.string().min(1).optional(),

  RPC_PRIMARY: z.url().default("https://evm-rpc-sei.stingray.plus"),
  RPC_FALLBACK: z.url().optional(),
  RPC_FALLBACK_2: z.url().optional(),

  /**
   * Absolute block to begin indexing at on a COLD database. Takes precedence over
   * START_BEHIND_HEAD when set. Requires an endpoint that can actually serve logs that far back —
   * a public Sei node typically cannot, which is why the indexer probes it at boot and says so
   * rather than looping on "unknown block".
   */
  START_BLOCK: z.coerce.number().int().positive().optional(),
  /** Also rewind an EXISTING watermark to START_BLOCK. Replay is idempotent, but re-reading
   *  millions of blocks is never what you want by accident, so it must be asked for. */
  START_BLOCK_FORCE: boolFromEnv(false),
  START_BEHIND_HEAD: intFromEnv(1200, 0, 5_000_000),

  /* The node's ceiling is 2000; asking for more fails the whole range. */
  LOG_RANGE: intFromEnv(1900, 1, 2000),
  POLL_MS: intFromEnv(400, 50, 60_000),

  DUST_FRACTION: z.coerce.number().min(0).max(1).default(0.01),
  REMINT_WINDOW_S: intFromEnv(900, 0, 86_400),

  /* Heroku (and most PaaS) assign the port at boot via $PORT and ignore anything else. It wins
     over API_PORT when present, so the same image runs locally and on a dyno unchanged. */
  PORT: z.coerce.number().int().min(1).max(65_535).optional(),
  API_PORT: intFromEnv(8080, 1, 65_535),
  WEB_PORT: intFromEnv(5173, 1, 65_535),

  /**
   * Heroku Postgres terminates TLS with a certificate signed by its own CA, which node-postgres
   * rejects by default — the connection fails with SELF_SIGNED_CERT_IN_CHAIN. Left unset this is
   * inferred: a non-loopback host means a managed database, which means SSL.
   */
  DATABASE_SSL: z.enum(["true", "false"]).optional(),
  /**
   * pg pool size PER PROCESS. Heroku's essential tier caps total connections at 20 and this app
   * runs two dynos against one database, so the default of 12 each would exhaust it.
   */
  PG_POOL_MAX: intFromEnv(12, 1, 100),

  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
});

export type Env = Readonly<z.infer<typeof EnvSchema>> & {
  databaseUrl: string;
  /** The port the API should actually bind: $PORT if the platform set one, else API_PORT. */
  apiPort: number;
  /** Whether to open the pg connection with TLS. */
  databaseSsl: boolean;
};

/**
 * A Homebrew Postgres has no `postgres` role — the superuser is your macOS username. Defaulting
 * to a hardcoded `postgres` is the single most common reason this repo appears to do nothing on
 * a fresh machine, so the default is derived, and the literal `postgres` is only a last resort.
 */
function defaultDatabaseUrl(): string {
  const user = process.env.PGUSER ?? process.env.USER ?? process.env.LOGNAME ?? "postgres";
  return `postgres://${user}@127.0.0.1:5432/jitswap`;
}

let cached: Env | null = null;

export function env(): Env {
  if (cached) return cached;
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.length ? i.path.join(".") : "(root)"}: ${i.message}`);
    console.error(`\n[config] .env is invalid:\n${lines.join("\n")}\n`);
    process.exit(1);
  }
  const databaseUrl = parsed.data.DATABASE_URL ?? defaultDatabaseUrl();
  const isLocal = /@(localhost|127\.0\.0\.1|::1)[:/]/.test(databaseUrl);
  cached = Object.freeze({
    ...parsed.data,
    databaseUrl,
    apiPort: parsed.data.PORT ?? parsed.data.API_PORT,
    databaseSsl: parsed.data.DATABASE_SSL ? parsed.data.DATABASE_SSL === "true" : !isLocal,
  });
  return cached;
}

/** RPC endpoints in priority order. Deduped so a copy-pasted .env cannot make the pool think it
 *  has three nodes when it has one. */
export function rpcUrls(): string[] {
  const e = env();
  return [...new Set([e.RPC_PRIMARY, e.RPC_FALLBACK, e.RPC_FALLBACK_2].filter(Boolean) as string[])];
}
