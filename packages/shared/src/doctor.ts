/**
 * `pnpm doctor` — check every prerequisite and say exactly what to do about each.
 * Run this first when the console shows nothing.
 */
import net from "node:net";
import { pool, q, DATABASE_URL } from "./db.ts";
import { RpcPool } from "./rpc.ts";
import { env, rpcUrls } from "./config.ts";
import { invariant } from "./invariant.ts";
import { truncateError } from "./errors.ts";

type DbInfoRow = { db: string; user: string; migrated: string | null; schema_present: string | null };
type DataCountRow = { pools: number; swaps: number; episodes: number; watermark: string | null };

const ok = (s: string) => { console.log(`  \x1b[32m✓\x1b[0m ${s}`); };
const bad = (s: string, fix?: string) => {
  console.log(`  \x1b[31m✗\x1b[0m ${s}`);
  if (fix) console.log(`      fix: ${fix}`);
  failed++;
};
const warn = (s: string, note?: string) => {
  console.log(`  \x1b[33m!\x1b[0m ${s}`);
  if (note) console.log(`      ${note}`);
};
let failed = 0;

function portFree(port: number): Promise<boolean> {
  return new Promise((res) => {
    const s = net.createServer();
    s.once("error", () => { res(false); });
    s.once("listening", () => s.close(() => { res(true); }));
    s.listen(port, "127.0.0.1");
  });
}

async function main() {
  console.log("\njit-swap doctor\n");

  /* ---------------------------------------------------------- database */
  console.log("database");
  const safe = DATABASE_URL.replace(/:[^:@/]*@/, ":***@");
  console.log(`      url: ${safe}`);
  let dbUp = false;
  try {
    const [row0] = await q<DbInfoRow>(
      `select current_database() db, current_user "user",
              to_regclass('public._migration') migrated,
              to_regclass('public.lp_episode') schema_present`);
    const row = invariant(row0, "aggregate yields exactly one row");
    ok(`connected to "${row.db}" as "${row.user}"`);
    dbUp = true;
    if (row.migrated && row.schema_present) ok("schema is migrated");
    else bad("schema is missing", "pnpm migrate");
  } catch (e: unknown) {
    const m = truncateError(e);
    if (m.includes('ECONNREFUSED')) bad("postgres is not reachable", "brew services start postgresql@16");
    else if (/role .* does not exist/i.test(m))
      bad(`role does not exist — ${m}`,
          `echo "DATABASE_URL=postgres://${process.env.USER}@127.0.0.1:5432/jitswap" >> .env`);
    else if (/database .* does not exist/i.test(m)) bad(`database missing — ${m}`, "createdb jitswap && pnpm migrate");
    else bad(m, "check DATABASE_URL in .env");
  }

  if (dbUp) {
    try {
      const [c0] = await q<DataCountRow>(
        `select (select count(*) from pool where create2_ok)::int pools,
                (select count(*) from swap)::int swaps,
                (select count(*) from lp_episode)::int episodes,
                (select v::text from meta where k='watermark') watermark`);
      const c = invariant(c0, "aggregate yields exactly one row");
      if (c.swaps > 0) ok(`data: ${c.pools} pools · ${c.swaps} swaps · ${c.episodes} positions`);
      else warn("database is empty", "normal on a first run — start `pnpm indexer` and wait a minute");
      const ts = await q<{ "?column?": number }>("select 1 from pg_extension where extname='timescaledb'");
      console.log(`      timescaledb: ${ts.length ? "enabled" : "not installed (fine — plain postgres)"}`);
    } catch { /* schema missing, already reported */ }
  }

  /* --------------------------------------------------------------- rpc */
  console.log("\nrpc");
  const urls = rpcUrls();
  const rpc = new RpcPool(urls, { timeoutMs: 12_000, failuresToEject: 1 });
  for (const url of urls) {
    const one = new RpcPool([url], { timeoutMs: 12_000, failuresToEject: 99 });
    try {
      const head = await one.blockNumber();
      try {
        const logs = await one.getLogs(head - 200, head - 3,
          ["0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67"]);
        ok(`${url} — head ${head}, getLogs ok (${logs.length} swaps / 200 blocks)`);
      } catch (e: unknown) {
        warn(`${url} — head ok but getLogs FAILED: ${truncateError(e, 60)}`,
             "usable as a fallback only; the indexer needs getLogs");
      }
    } catch (e: unknown) {
      warn(`${url} — unreachable: ${truncateError(e, 60)}`);
    }
  }
  try {
    await rpc.blockNumber();
    ok("at least one rpc node is usable");
  } catch {
    bad("no rpc node is usable", "set RPC_PRIMARY in .env to an endpoint that serves eth_getLogs");
  }

  /* ------------------------------------------------------------- ports */
  console.log("\nports");
  const cfg = env();
  const apiPort = cfg.API_PORT;
  const webPort = cfg.WEB_PORT;
  for (const [name, port] of [["api", apiPort], ["web", webPort]] as [string, number][]) {
    if (await portFree(port)) ok(`${port} free (${name})`);
    else warn(`${port} is in use (${name})`, `if that is not our own process: lsof -ti:${port} | xargs kill`);
  }

  console.log(failed ? `\n\x1b[31m${failed} problem(s) to fix.\x1b[0m\n`
                     : "\n\x1b[32mall good — run `pnpm dev`.\x1b[0m\n");
  await pool.end();
  process.exit(failed ? 1 : 0);
}

main().catch((e: unknown) => { console.error(truncateError(e)); process.exit(1); });
