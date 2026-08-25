/**
 * The error surface: one taxonomy, one redactor, one truncator.
 *
 * The rule this file exists to enforce is that no error text reaches a log line, a Postgres
 * column, or an HTTP response without passing through `truncateError`. That is not hygiene
 * theatre — viem embeds the full RPC URL in its error messages, and an RPC URL for a paid
 * endpoint carries the API key in its path. A single unscrubbed `console.error(err)` publishes
 * the provider credential to whatever is scraping stdout.
 */

/** Only scalars may be echoed to a client: a nested object would let a viem error's `url`
 *  or a pg error's parameter array ride out to the browser inside `details`. */
type SafeScalar = string | number | boolean | null;
export type HttpishDetails =
  | SafeScalar
  | Record<string, SafeScalar>
  | readonly (SafeScalar | Record<string, SafeScalar>)[];

/** An error that carries the HTTP status it should produce. Anything else becomes a 500. */
export class HttpishError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: HttpishDetails;

  constructor(status: number, code: string, message?: string, details?: HttpishDetails) {
    super(message ?? code);
    this.name = "HttpishError";
    this.status = status;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

/**
 * Indexer-side failure taxonomy. Branching on `kind` beats string-matching a provider's message,
 * which changes without notice and differs per endpoint.
 *
 * `transient` is the load-bearing field: it means "retry the same range, consume no budget".
 * A permanent failure retried forever is how an indexer silently stops advancing.
 */
export const FAILURE_KINDS = [
  "RPC_TIMEOUT",
  "RPC_RATE_LIMIT",
  "RPC_UNKNOWN_BLOCK",
  "RPC_MALFORMED",
  "DB_SERIALIZATION",
  "DB_CONSTRAINT",
  "DECODE",
  "UNKNOWN",
] as const;
export type FailureKind = (typeof FAILURE_KINDS)[number];

export type Classified = { kind: FailureKind; transient: boolean; detail: string };

/**
 * ORDER IS LOAD-BEARING — first match wins. `Unknown block` must be tested before the generic
 * timeout rule: it means head and logs came from different nodes (CLAUDE.md 7.2) and is fixed by
 * retrying on the sticky node, not by backing off.
 */
const RULES: readonly { kind: FailureKind; transient: boolean; test: RegExp }[] = [
  { kind: "RPC_UNKNOWN_BLOCK", transient: true, test: /unknown block|header not found|block not found/i },
  { kind: "RPC_RATE_LIMIT", transient: true, test: /too busy|rate.?limit|429|no backend is currently healthy/i },
  { kind: "RPC_TIMEOUT", transient: true, test: /timeout|timed out|aborted|ECONNRESET|ETIMEDOUT|socket hang up/i },
  { kind: "RPC_MALFORMED", transient: false, test: /invalid json|unexpected token|malformed/i },
  { kind: "DB_SERIALIZATION", transient: true, test: /40001|40P01|could not serialize|deadlock detected/i },
  { kind: "DB_CONSTRAINT", transient: false, test: /duplicate key|violates .* constraint|numeric field overflow/i },
  { kind: "DECODE", transient: false, test: /decode|abi|size mismatch/i },
];

export function classify(err: unknown): Classified {
  const detail = truncateError(err);
  for (const r of RULES) if (r.test.test(detail)) return { kind: r.kind, transient: r.transient, detail };
  /* Unknown is treated as transient: an indexer that stops on an unrecognised error is worse
     than one that retries it, because the watermark is the thing we must not lose. */
  return { kind: "UNKNOWN", transient: true, detail };
}

/**
 * Replace every URL with its origin. `https://rpc.example.com/v1/SECRETKEY?token=abc`
 * becomes `https://rpc.example.com` — enough to identify which endpoint failed, nothing more.
 */
export function scrubUrls(text: string): string {
  return text.replace(/https?:\/\/[^\s"'`)\]}]+/g, (m) => {
    try { return new URL(m).origin; } catch { return "[scrubbed-url]"; }
  });
}

export const ERROR_DETAIL_MAX = 500;

/**
 * The ONLY sanctioned way to turn an unknown error into a string.
 *
 * Leads with the wrapped `.cause` when there is one: a wrapper's own message is often just
 * "request failed", and the real reason (the RPC error code, the SQLSTATE) would otherwise be
 * the part that gets truncated away.
 */
export function truncateError(err: unknown, max: number = ERROR_DETAIL_MAX): string {
  const cause = err !== null && typeof err === "object" ? (err as { cause?: unknown }).cause : undefined;
  const show = (v: unknown): string =>
    v instanceof Error ? `${v.name}: ${v.message}` : typeof v === "object" && v !== null ? JSON.stringify(v) : String(v);
  const text = cause != null && cause !== err ? `${show(cause)} — ${show(err)}` : show(err);
  return scrubUrls(text).slice(0, max);
}
