import { getAddress, type Address, type Hex, type Log } from "viem";
import type { RawBlock } from "../../shared/src/rpc.ts";
import { WATCHED_TOPIC0, T, NPM, STAKER } from "../../shared/src/chain.ts";
import { RpcPool } from "../../shared/src/rpc.ts";
import { env, rpcUrls } from "../../shared/src/config.ts";
import { createLogger } from "../../shared/src/logger.ts";
import { truncateError, classify } from "../../shared/src/errors.ts";
import { pool as pg, q, getMeta, setMeta, tx, preflight } from "../../shared/src/db.ts";
import { Registry } from "./registry.ts";
import { Pricer } from "./pricing.ts";
import { Engine, type BlockInfo } from "./engine.ts";

const cfg = env();
const log = createLogger({ name: "indexer", level: cfg.LOG_LEVEL });

const LOG_RANGE = cfg.LOG_RANGE;
const POLL_MS = cfg.POLL_MS;
const REMINT_WINDOW_S = cfg.REMINT_WINDOW_S;

/**
 * eth_getLogs returns hex strings; viem's `Log` wants bigints and a checksummed address. This is
 * the shape as it comes off the wire, converted exactly once in the block loop.
 */
type RawLog = {
  address: string; topics: [Hex, ...Hex[]] | []; data: Hex;
  blockNumber: string; logIndex: string; transactionHash: Hex;
};

/** The only emitters whose ERC-721 Transfer we care about; see the filter in the block loop. */
const OWNERSHIP_CONTRACTS = new Set([NPM.toLowerCase(), STAKER.toLowerCase()]);

const rpc = new RpcPool(rpcUrls(), { timeoutMs: 25_000, cooldownMs: 60_000, failuresToEject: 2 });
const reg = new Registry();
const pricer = new Pricer(reg);
const engine = new Engine(reg, pricer);

let stopping = false;
let shuttingDown = false;

/**
 * One idempotent shutdown, in reverse dependency order: stop claiming new work, let the in-flight
 * batch finish (it owns an open transaction), then drain the pool.
 *
 * The hard timer is `.unref()`d so it cannot itself hold the loop open — a force-exit timer that
 * keeps the process alive defeats the clean exit it exists to guarantee. The block loop can sit
 * in a 25s RPC await, so the budget has to exceed that or SIGTERM would routinely kill a batch
 * mid-transaction.
 */
async function shutdown(reason: string, code = 0): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  stopping = true;
  log.info({ reason }, "shutting down");

  const hard = setTimeout(() => {
    log.error({ reason }, "shutdown timed out — forcing exit");
    process.exit(code || 1);
  }, 35_000);
  hard.unref();

  try {
    await drained;              // the block loop's own exit, after the current batch commits
    await pg.end();
  } catch (e) {
    log.error({ err: e }, "error during shutdown");
  }
  clearTimeout(hard);
  process.exit(code);
}

process.on("SIGINT", () => { void shutdown("SIGINT"); });
process.on("SIGTERM", () => { void shutdown("SIGTERM"); });

/* Fail loud, never silently: an unhandled rejection means a promise escaped the block loop, and
   continuing past it would advance the watermark over work that never happened. */
process.on("unhandledRejection", (err) => {
  log.error({ err }, "unhandled rejection — treating as fatal");
  void shutdown("unhandledRejection", 1);
});
process.on("uncaughtException", (err) => {
  log.error({ err }, "uncaught exception — treating as fatal");
  void shutdown("uncaughtException", 1);
});

/** Resolves when the block loop has exited cleanly; shutdown() waits on it. */
let resolveDrained: () => void;
const drained = new Promise<void>((r) => { resolveDrained = r; });

async function main() {
  await preflight("indexer");
  await reg.load();
  await engine.load();
  pricer.refresh();

  log.info({ nodes: rpcUrls().join(", ") }, "rpc pool");
  const head = await rpc.blockNumber();
  const stored = await getMeta<number>("watermark");
  const watermarkStart = await resolveStartWatermark(stored, head);
  let watermark = watermarkStart;
  log.info({ head, watermark, behind: head - watermark }, "resuming");

  let lastHash: Hex | null = (await getMeta<Hex>("last_hash")) ?? null;
  let lastReport = Date.now();
  let lastRemint = 0;

  while (!stopping) {
    let h: number;
    try {
      h = await rpc.blockNumber();
    } catch (e) {
      log.warn({ err: e, kind: classify(e).kind }, "head fetch failed");
      await sleep(1000); continue;
    }

    if (h <= watermark) { await sleep(POLL_MS); continue; }

    const from = watermark + 1;
    const to = Math.min(h, from + LOG_RANGE - 1);

    let logs: unknown[];
    try {
      /* One sticky node answers both the head and this range. viem's fallback
         transport would happily take the head from node A and the logs from
         node B, and Sei's public endpoints drift far enough apart that you then
         get "Unknown block" forever. */
      logs = await rpc.getLogs(from, to, WATCHED_TOPIC0);
    } catch (e) {
      log.warn({ from, to, err: e, kind: classify(e).kind }, "getLogs failed");
      await sleep(1500); continue;
    }

    /**
     * Transfer(address,address,uint256) has the SAME topic0 for ERC-721 and ERC-20 — the
     * signatures are byte-identical — and eth_getLogs is called without an address filter, so
     * this response carries every token transfer on Sei (measured: ~5x the Swap volume). Only
     * the position NFT and the staker matter. Dropping the rest here is what keeps blockNums
     * honest: otherwise a block whose only event was an unrelated ERC-20 transfer still got a
     * full `eth_getBlockByNumber(.., true)` body fetched, which is how 298 blocks of real pool
     * activity turned into 370 header fetches and broke the documented ~7%-of-blocks property.
     */
    const norm: Log[] = (logs as RawLog[])
      .map((l) => ({
        ...l,
        blockNumber: BigInt(l.blockNumber),
        logIndex: Number(l.logIndex),
        address: getAddress(l.address),
      } as unknown as Log))
      .filter((l) => l.topics[0] !== T.Transfer || OWNERSHIP_CONTRACTS.has(l.address.toLowerCase()));

    const blockNums = [...new Set(norm.map((l) => Number(l.blockNumber)))].sort((a, b) => a - b);
    const blocks = new Map<number, BlockInfo>();
    const txOrigin = new Map<string, Address>();

    if (blockNums.length) {
      /* headers only for blocks that produced logs — ~7% of them */
      let fetched: RawBlock[];
      try {
        fetched = await rpc.getBlocks(blockNums);
      } catch (e) {
        log.warn({ from, to, err: e, kind: classify(e).kind }, "getBlocks failed");
        await sleep(1500); continue;
      }
      for (const b of fetched) {
        const num = parseInt(b.number, 16);
        blocks.set(num, {
          number: num,
          ts: new Date(parseInt(b.timestamp, 16) * 1000),
          hash: b.hash as Hex,
          parentHash: b.parentHash as Hex,
        });
        for (const t of b.transactions ?? []) {
          if (typeof t === "object" && t.from) txOrigin.set(t.hash, getAddress(t.from));
        }
      }
      /* Sei has never reorged in our measurements, but ten lines turns an
         unbounded risk into a page. */
      const ordered = [...blocks.values()].sort((a, b) => a.number - b.number);
      for (let i = 1; i < ordered.length; i++) {
        const cur = ordered[i], prev = ordered[i - 1];
        if (!cur || !prev) continue;
        if (cur.number === prev.number + 1 && cur.parentHash !== prev.hash) {
          log.error({ block: cur.number }, "parent hash break — possible reorg");
        }
      }
      const tail = ordered[ordered.length - 1];
      if (tail) lastHash = tail.hash;
    }

    try {
      await tx(async (c) => {
        for (const b of blocks.values()) {
          await q(`insert into block(number,ts,hash,parent_hash) values($1,$2,$3,$4)
                   on conflict (number) do nothing`,
            [b.number, b.ts, Buffer.from(b.hash.slice(2), "hex"), Buffer.from(b.parentHash.slice(2), "hex")], c);
        }
        if (norm.length) {
          pricer.refresh();
          await engine.processBatch(norm, blocks, txOrigin, c);
          pricer.refresh();
        }
        await setMeta("watermark", to, c);
        if (lastHash) await setMeta("last_hash", lastHash, c);
      });
      watermark = to;
    } catch (e) {
      log.error({ from, to, err: e, kind: classify(e).kind }, "batch failed");
      /* The transaction rolled back but the engine's and registry's Maps did not. Re-read them
         from the database before retrying the same range, or the retry sees positions and pools
         that no longer exist and silently skips opening their episodes. */
      try {
        await engine.reload();
        await reg.reload();
      } catch (re) {
        log.error({ err: re }, "state reload failed");
      }
      await sleep(1500);
      continue;
    }

    /* periodic: pool state + the ALM re-mint discriminator */
    const now = Date.now();
    if (now - lastRemint > 30_000) {
      lastRemint = now;
      /* Best-effort side channels: they must not fail the batch, but they log at the catch —
         a silently-failing pool-state write means every price downstream is stale. */
      await engine.persistPoolState(pg).catch((e: unknown) => { log.warn({ err: e }, "persistPoolState failed"); });
      await remintSweep().catch((e: unknown) => { log.warn({ err: e }, "remint sweep failed"); });
    }

    if (now - lastReport > 5000) {
      lastReport = now;
      const lag = h - watermark;
      log.info({
        blk: watermark, lag, pools: reg.pools.size,
        swaps: engine.swapsWritten, lp: engine.lpWritten,
        opened: engine.episodesOpened, closed: engine.episodesClosed,
        sei: `$${pricer.seiPriceUsd.toFixed(4)}`,
      }, "indexing");
    }
    if (to >= h) await sleep(POLL_MS);
  }

  log.info({}, "block loop stopped");
  resolveDrained();
}

/**
 * Where to begin, in priority order: an explicit START_BLOCK, then a stored watermark, then
 * START_BEHIND_HEAD blocks back from the head.
 *
 * The watermark is the one piece of state that must never be lost or silently moved, so an
 * explicit START_BLOCK that disagrees with a stored watermark does NOT win by default — it says
 * so and stands down. Rewinding is safe (swap inserts are on-conflict-do-nothing, the rollups are
 * derived from what the insert actually accepted, and the LP replay guard drops events already in
 * lp_event), but re-reading a large range is never something to do by accident.
 */
async function resolveStartWatermark(stored: number | null, head: number): Promise<number> {
  const target = cfg.START_BLOCK;

  if (target === undefined) {
    if (stored != null) return stored;
    log.info({ startBehindHead: cfg.START_BEHIND_HEAD },
      "cold database — no backfill by design, starting behind the head");
    return head - cfg.START_BEHIND_HEAD;
  }

  if (target > head) {
    log.error({ startBlock: target, head }, "START_BLOCK is ahead of the chain head — nothing to index");
    process.exit(1);
  }

  if (stored != null && !cfg.START_BLOCK_FORCE) {
    log.warn({ startBlock: target, watermark: stored },
      "START_BLOCK ignored: this database already has a watermark. " +
      "Set START_BLOCK_FORCE=true to rewind to it, or drop the database to start clean");
    return stored;
  }

  if (stored != null) {
    log.warn({ from: stored, to: target }, "START_BLOCK_FORCE — rewinding the watermark");
  }

  /* Fail at boot rather than looping on "unknown block": most public Sei endpoints prune, so a
     START_BLOCK more than a few thousand blocks back is simply unservable and the operator needs
     to hear that now, with the number, not from a scrolling error. */
  const probeFrom = target;
  const probeTo = Math.min(head, target + 1);
  try {
    await rpc.getLogs(probeFrom, probeTo, WATCHED_TOPIC0);
    log.info({ startBlock: target, behindHead: head - target }, "START_BLOCK is servable — starting there");
  } catch (e) {
    log.error({ startBlock: target, behindHead: head - target, err: e },
      "the RPC endpoint cannot serve logs at START_BLOCK — use an archive-capable endpoint (CLAUDE.md 7.2)");
    process.exit(1);
  }

  await setMeta("watermark", target - 1);
  return target - 1;
}

/**
 * JIT ends with capital LEAVING the pool; an automated rebalance ends with it
 * re-entering in a different range. Steer-style vaults are legitimate and would
 * otherwise drown the signal, so we classify rather than discard.
 */
async function remintSweep() {
  await q(
    `update lp_episode e
        set remint_ratio = sub.ratio,
            klass = case when sub.ratio >= 0.7 then 'REBALANCE' else e.klass end
            /* ratio is null when the close could not be priced: greatest(1, 0) made the
               denominator $1, so any re-mint over $0.70 scored 1.0 and overrode a real
               ATOMIC_JIT with REBALANCE. Unknown must stay unknown. */
       from (
         select e2.id,
                case when coalesce(e2.notional_close_usd, 0) <= 0 then null
                     else least(1.0, coalesce(sum(l.value_usd),0) / e2.notional_close_usd)
                end as ratio
           from lp_episode e2
           left join lp_event l
             on l.pool = e2.pool and l.owner = e2.owner
            and l.action in ('MINT','INCREASE')
            and l.ts > e2.closed_ts
            and l.ts <= e2.closed_ts + ($1 || ' seconds')::interval
          where e2.closed_ts is not null
            and e2.remint_ratio is null
            and e2.closed_ts < now() - ($1 || ' seconds')::interval
          group by e2.id, e2.notional_close_usd
          limit 500
       ) sub
      where e.id = sub.id`,
    [REMINT_WINDOW_S],
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

main().catch((e: unknown) => {
  log.error({ err: e }, "indexer failed to start");
  console.error(truncateError(e));
  process.exit(1);
});
