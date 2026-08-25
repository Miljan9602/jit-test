/**
 * A structured logger seam — deliberately ~60 lines and dependency-free.
 *
 * The standards call for pino. pino's real contributions here are machine-parseable JSON, level
 * filtering, child contexts, and init-time redaction; all four fit in this file, and this repo's
 * stated convention is to stay thin (no ORM, no chart library, no build step). What matters is
 * that there is ONE seam: if this ever needs pino's transports or its serializers, `createLogger`
 * is the only thing that changes, because nothing else in the codebase calls `console.*`.
 *
 * Redaction here is defence-in-depth, not the primary control. The primary control is `Secret`
 * in config.ts, which makes a credential structurally unable to stringify.
 */
import { truncateError } from "./errors.ts";

export const LEVELS = ["debug", "info", "warn", "error"] as const;
export type Level = (typeof LEVELS)[number];
const RANK: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export type Fields = Record<string, unknown>;

export type Logger = {
  debug(fields: Fields, msg: string): void;
  info(fields: Fields, msg: string): void;
  warn(fields: Fields, msg: string): void;
  error(fields: Fields, msg: string): void;
  /** Bind context carried by every subsequent line — a pool address, an episode id. */
  child(bindings: Fields): Logger;
};

/** Field names whose value never belongs in a log line, matched case-insensitively. */
const REDACT = [/pk$/i, /key$/i, /secret/i, /password/i, /authorization/i, /token$/i];
const isSecretKey = (k: string) => REDACT.some((r) => r.test(k));

function sanitize(fields: Fields): Fields {
  const out: Fields = {};
  for (const [k, v] of Object.entries(fields)) {
    if (isSecretKey(k)) { out[k] = "[redacted]"; continue; }
    /* `err` is reserved: it is always an unknown thrown value and always goes through the one
       scrubber, so an RPC URL embedded by viem cannot reach stdout. */
    if (k === "err") { out[k] = truncateError(v); continue; }
    out[k] = typeof v === "bigint" ? v.toString() : v;
  }
  return out;
}

export function createLogger(opts: { level?: Level; name: string; pretty?: boolean }): Logger {
  const min = RANK[opts.level ?? "info"];
  const pretty = opts.pretty ?? process.stdout.isTTY;

  const make = (bindings: Fields): Logger => {
    const emit = (level: Level, fields: Fields, msg: string) => {
      if (RANK[level] < min) return;
      const merged = sanitize({ ...bindings, ...fields });
      if (pretty) {
        const tail = Object.entries(merged).map(([k, v]) => `${k}=${String(v)}`).join(" ");
         
        console.log(`[${opts.name}] ${msg}${tail ? " · " + tail : ""}`);
        return;
      }
       
      console.log(JSON.stringify({ t: new Date().toISOString(), level, name: opts.name, msg, ...merged }));
    };
    return {
      debug: (f, m) => { emit("debug", f, m); },
      info: (f, m) => { emit("info", f, m); },
      warn: (f, m) => { emit("warn", f, m); },
      error: (f, m) => { emit("error", f, m); },
      child: (b) => make({ ...bindings, ...b }),
    };
  };
  return make({});
}
