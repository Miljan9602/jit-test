import { decodeEventLog, keccak256, encodePacked, getAddress, type Address, type Hex, type Log } from "viem";
import {
  FACTORY, NPM, STAKER, T, POOL_EVENTS, NPM_EVENTS, STAKER_EVENTS, FACTORY_EVENTS, NPM_ABI, makeClient,
} from "../../shared/src/chain.ts";
import { q, hexToBytea, type Q, type Param } from "../../shared/src/db.ts";
import { invariant } from "../../shared/src/invariant.ts";
import { createLogger } from "../../shared/src/logger.ts";
import { env } from "../../shared/src/config.ts";
import type { Registry, PoolRow } from "./registry.ts";
import type { Pricer } from "./pricing.ts";

const log = createLogger({ name: "engine", level: env().LOG_LEVEL });

const NPM_L = NPM.toLowerCase();
const STAKER_L = STAKER.toLowerCase();
const FACTORY_L = FACTORY.toLowerCase();

const DUST = env().DUST_FRACTION;

/**
 * Postgres encodes the bind-parameter count of an extended-protocol message as an int16, so a
 * single statement can carry at most 65535 parameters. swap is 17 columns and lp_event is 16, and
 * a cold start (START_BEHIND_HEAD=1200) or twenty minutes of downtime produces tens of thousands
 * of rows — one unchunked INSERT then fails outright and the batch retries forever from the same
 * watermark, so the indexer can never catch up. 1000 rows is 17k parameters: comfortably inside
 * the ceiling for both tables.
 */
const INSERT_CHUNK_ROWS = 1000;

function* chunked<T>(rows: readonly T[], size: number): Generator<T[]> {
  for (let i = 0; i < rows.length; i += size) yield rows.slice(i, i + size);
}

/** numeric(30,6) holds 24 integer digits. Past that the UPDATE throws and kills the batch. */
const NUMERIC_MAX = 1e18;
function clampNumeric(v: number): number | null {
  if (!Number.isFinite(v)) return null;
  return Math.max(-NUMERIC_MAX, Math.min(NUMERIC_MAX, v));
}

export type BlockInfo = { number: number; ts: Date; hash: Hex; parentHash: Hex };

/**
 * Everything closeEpisode needs, snapshotted at the moment the burn was seen. The live `Pos` is
 * reset to zero immediately (so later logs in the same batch see an empty position) and the pool
 * row keeps mutating as the batch's remaining swaps are decoded, so neither can be read later.
 */
type PendingClose = {
  episodeId: number;
  pool: Address;
  tickLower: number;
  tickUpper: number;
  peak: bigint;
  openedTs: Date;
  openedBlock: number;
  openedLogIndex: number;
  closedBlock: number;
  closedLogIndex: number;
  closedTs: Date;
  closeUsd: number;
  poolFee: number;
  poolTickSpacing: number;
  poolLiquidity: bigint;
};

/* ------------------------------------------------------------- event args */
/**
 * The decoded shapes of every event we consume, and ONE cast to reach them.
 *
 * viem's decodeEventLog returns a union across all events in the ABI, so reading `.args.amount0`
 * off it required a cast at every call site — and `as any` at ~20 sites is how a mis-decoded burn
 * amount becomes a silent money bug. The cast now lives in `argsOf` alone: the topic0 has already
 * selected the event before we get here, so naming its shape is a claim we can actually check
 * against the ABI in chain.ts, one place, instead of twenty implicit ones.
 */
type SwapArgs = { sender: Address; recipient: Address; amount0: bigint; amount1: bigint;
                  sqrtPriceX96: bigint; liquidity: bigint; tick: number };
type InitializeArgs = { sqrtPriceX96: bigint; tick: number };
type LiquidityArgs = { owner: Address; tickLower: number; tickUpper: number;
                       amount?: bigint; amount0?: bigint; amount1?: bigint };
type NpmLiquidityArgs = { tokenId: bigint; liquidity?: bigint; amount0: bigint; amount1: bigint };
type TransferArgs = { from: Address; to: Address; tokenId: bigint };
type DepositTransferredArgs = { tokenId: bigint; oldOwner: Address; newOwner: Address };
type PoolCreatedArgs = { token0: Address; token1: Address; fee: number; tickSpacing: number; pool: Address };

/**
 * The single sanctioned cast out of viem's decoded-event union.
 *
 * T is the caller's claim about WHICH event this log is. topic0 has already selected it at the
 * call site, but the ABI's union type cannot express that, so the narrowing lives here — once,
 * named, and checkable against chain.ts — instead of as `as any` at twenty call sites.
 */
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
function argsOf<T>(abi: readonly unknown[], log: Pick<Log, "data" | "topics">): T {
  const decoded = decodeEventLog({
    abi,
    data: log.data,
    topics: log.topics,
  });
  return (decoded as unknown as { args: T }).args;
}

/* --------------------------------------------------------------- row shapes */
/** bytea -> Buffer, numeric -> string (db.ts pins the parser so money is never a float). */
type PositionDbRow = {
  position_key: Buffer; token_id: string | null; pool: Buffer; owner: Buffer;
  tick_lower: number; tick_upper: number; liquidity: string; peak_liquidity: string;
  opened_ts: Date | null; opened_block: number | null; opened_log_index: number | null;
  open_episode_id: number | null; source: string; pre_history: boolean;
};
type SeenLogRow = { block_number: number; log_index: number };
type WindowMetrics = { window_volume: number; in_range: number; swaps: number; cps: number };
type BaselineRow = { v: number; span_s: number | null };
type EpisodeFeeRow = { fees_usd: string | null; fees_exact: boolean; notional_open_usd: string | null };

/* ------------------------------------------------------------------ state */
type Pos = {
  key: Hex; tokenId: bigint | null; pool: Address; owner: Address;
  tickLower: number; tickUpper: number;
  liquidity: bigint; peak: bigint;
  openedTs: Date | null; openedBlock: number | null; openedLogIndex: number | null;
  episodeId: number | null;
  source: string; preHistory: boolean;
};

export class Engine {
  private positions = new Map<string, Pos>();
  /** position_key -> the episode id its most recent burn closed, for the exact-fee Collect. */
  private lastClosed = new Map<string, number>();
  private nftOwner = new Map<string, Address>();     // tokenId -> owner
  private stakerOwner = new Map<string, Address>();  // tokenId -> depositor
  private client = makeClient();
  swapsWritten = 0;
  lpWritten = 0;
  episodesOpened = 0;
  episodesClosed = 0;

  /* Explicit fields, not constructor parameter properties: those are not erasable syntax, so
     they compile under tsc but throw under Node's native type-stripping (erasableSyntaxOnly). */
  private readonly reg: Registry;
  private readonly pricer: Pricer;

  constructor(reg: Registry, pricer: Pricer) {
    this.reg = reg;
    this.pricer = pricer;
  }

  async load() {
    for (const r of await q<PositionDbRow>("select * from position where liquidity > 0")) {
      const key = "0x" + (r.position_key).toString("hex");
      this.positions.set(key, {
        key: key as Hex,
        tokenId: r.token_id ? BigInt(r.token_id) : null,
        pool: getAddress("0x" + (r.pool).toString("hex")),
        owner: getAddress("0x" + (r.owner).toString("hex")),
        tickLower: r.tick_lower, tickUpper: r.tick_upper,
        liquidity: BigInt(r.liquidity), peak: BigInt(r.peak_liquidity),
        openedTs: r.opened_ts, openedBlock: r.opened_block,
        openedLogIndex: r.opened_log_index ?? null,
        episodeId: r.open_episode_id, source: r.source, preHistory: r.pre_history,
      });
    }
    log.info({ open: this.positions.size }, "loaded open positions");
  }

  /**
   * Rebuild in-memory position state from the database.
   *
   * processBatch mutates `positions` (liquidity, peak, episodeId) as it walks the logs, but those
   * mutations are NOT part of the transaction wrapping the batch. A batch that rolled back left
   * the Map holding writes the database had discarded, and because the replay guard reads
   * lp_event — also rolled back — nothing was filtered on the retry: a position whose Mint had
   * already been applied in memory no longer looked like it was opening, so no episode was created
   * at all and its eventual burn updated an episode id that no longer existed. Failures are rare;
   * re-reading a few hundred rows is the cheap, provably-consistent answer.
   */
  async reload() {
    this.positions.clear();
    this.lastClosed.clear();
    await this.load();
  }

  positionKey(pool: Address, owner: Address, tl: number, tu: number): Hex {
    return keccak256(encodePacked(["address", "address", "int24", "int24"], [pool, owner, tl, tu]));
  }

  private async ownerOfToken(tokenId: bigint): Promise<Address> {
    const k = tokenId.toString();
    const cached = this.nftOwner.get(k);
    if (cached) return cached;
    try {
      const o = (await this.client.readContract({
        address: NPM, abi: NPM_ABI, functionName: "ownerOf", args: [tokenId],
      }));
      const resolved = o.toLowerCase() === STAKER_L ? (this.stakerOwner.get(k) ?? o) : o;
      this.nftOwner.set(k, resolved);
      return resolved;
    } catch {
      return NPM;
    }
  }

  /* --------------------------------------------------------------- process */
  async processBatch(logs: Log[], blocks: Map<number, BlockInfo>, txOrigin: Map<string, Address>, client: Q) {
    /* A batch that failed halfway is retried from the same watermark. Swap and
       lp_event inserts are idempotent, but the position/episode state machine is
       not — so drop any log we have already accounted for. */
    if (logs.length) {
      const nums = logs.map((l) => Number(l.blockNumber));
      const seen = new Set(
        (await q<SeenLogRow>(
          `select block_number, log_index from lp_event where block_number between $1 and $2`,
          [Math.min(...nums), Math.max(...nums)], client,
        )).map((r) => `${r.block_number}:${r.log_index}`));
      if (seen.size) {
        logs = logs.filter((l) => !seen.has(`${Number(l.blockNumber)}:${Number(l.logIndex)}`));
      }
    }

    /* group by tx so pool events can be joined to their NPM counterpart */
    const byTx = new Map<string, Log[]>();
    for (const l of logs) {
      const k = l.transactionHash ?? "";
      let bucket = byTx.get(k);
      bucket ??= [];
      byTx.set(k, bucket);
      bucket.push(l);
    }

    /* ERC-721 + staker ownership first: later events in the same batch need it */
    for (const l of logs) {
      const a = l.address.toLowerCase();
      if (a === NPM_L && l.topics[0] === T.Transfer) {
        const d = argsOf<TransferArgs>(NPM_EVENTS, l);
        const to = getAddress(d.to);
        /* burning the position NFT happens in the SAME tx as the final Burn.
           Overwriting the owner with 0x0 here would attribute the exit to nobody. */
        if (to !== "0x0000000000000000000000000000000000000000") {
          this.nftOwner.set(String(d.tokenId), to);
        }
      } else if (a === STAKER_L && l.topics[0] === T.DepositTransferred) {
        const d = argsOf<DepositTransferredArgs>(STAKER_EVENTS, l);
        this.stakerOwner.set(String(d.tokenId), getAddress(d.newOwner));
        this.nftOwner.set(String(d.tokenId), getAddress(d.newOwner));
      } else if (a === FACTORY_L && l.topics[0] === T.PoolCreated) {
        const d = argsOf<PoolCreatedArgs>(FACTORY_EVENTS, l);
        await this.reg.admit(getAddress(d.pool), client);
      }
    }

    const swapRows: Param[][] = [];
    const lpRows: Param[][] = [];
    /* fees are exact when Collect and Burn land in the same tx for one position */
    const burnAmts = new Map<string, { a0: bigint; a1: bigint }>();
    /**
     * Episode closes are DEFERRED to after the swaps are written.
     *
     * closeEpisode computes its window by querying the `swap` table. This batch's own swaps are
     * still sitting in `swapRows` until flushSwaps() runs, so closing inline made a position that
     * opened and closed inside one batch see an EMPTY window: swap_count 0, window volume 0, and
     * therefore NO_CAPTURE — which is every atomic JIT, the exact thing this indexer exists to
     * measure. Collect the closes here, flush the swaps, then run them.
     */
    const pendingCloses: PendingClose[] = [];

    for (const [txHash, txLogs] of byTx) {
      const npmInc = txLogs.filter((l) => l.address.toLowerCase() === NPM_L && l.topics[0] === T.IncreaseLiquidity);
      const npmDec = txLogs.filter((l) => l.address.toLowerCase() === NPM_L && l.topics[0] === T.DecreaseLiquidity);
      /* The NPM emits its own Collect alongside the pool's. Without it a pool Collect owned by
         the NPM never resolved a tokenId, so it keyed on keccak(pool, NPM, ticks) instead of the
         padded tokenId the Burn used — the exact-fee lookup could never match and fees_exact was
         unreachable for every NFT position. Note this is T.NpmCollect: the NPM and pool Collect
         share a name and have DIFFERENT topic0s (CLAUDE.md 7.4). */
      const npmCol = txLogs.filter((l) => l.address.toLowerCase() === NPM_L && l.topics[0] === T.NpmCollect);
      const origin = txOrigin.get(txHash) ?? "0x0000000000000000000000000000000000000000";

      for (const l of txLogs) {
        const addr = l.address.toLowerCase();
        const topic = l.topics[0];
        const blk = blocks.get(Number(l.blockNumber));
        if (!blk) continue;

        /* ---------------------------------------------------- pool events */
        if (topic === T.Swap || topic === T.Mint || topic === T.Burn || topic === T.PoolCollect || topic === T.Initialize) {
          let p = this.reg.get(addr);
          p ??= (await this.reg.admit(getAddress(l.address), client)) ?? undefined;
          if (!p) continue;   // not a DragonSwap CL pool

          if (topic === T.Initialize) {
            const d = argsOf<InitializeArgs>(POOL_EVENTS, l);
            p.sqrtPriceX96 = d.sqrtPriceX96; p.tick = d.tick;
            continue;
          }

          if (topic === T.Swap) {
            const d = argsOf<SwapArgs>(POOL_EVENTS, l);
            const tickBefore = p.tick;
            p.sqrtPriceX96 = d.sqrtPriceX96;
            p.tick = d.tick;
            p.liquidity = d.liquidity;
            const { usd, tracked } = this.pricer.swapUsd(p, d.amount0, d.amount1);
            const feeUsd = usd * (p.fee / 1e6);

            swapRows.push([
              blk.ts, Number(l.blockNumber), Number(l.logIndex), hexToBytea(txHash),
              hexToBytea(p.address), hexToBytea(d.sender), hexToBytea(d.recipient),
              hexToBytea(origin), d.amount0.toString(), d.amount1.toString(),
              d.sqrtPriceX96.toString(), d.liquidity.toString(),
              tickBefore, d.tick, usd, feeUsd, tracked,
            ]);
            continue;
          }

          /* ------------------------------------------------- liquidity */
          const d = argsOf<LiquidityArgs>(POOL_EVENTS, l);
          const rawOwner = getAddress(d.owner);
          const tl = d.tickLower, tu = d.tickUpper;

          let tokenId: bigint | null = null;
          let owner = rawOwner;
          let source = "DIRECT";
          if (rawOwner.toLowerCase() === NPM_L) {
            source = "NPM";
            const pool2 = topic === T.Mint ? npmInc : topic === T.Burn ? npmDec : npmCol;
            const only = pool2.length === 1 ? pool2[0] : undefined;
            if (only) {
              const nd = argsOf<NpmLiquidityArgs>(NPM_EVENTS, only);
              tokenId = nd.tokenId;
            } else if (pool2.length > 1) {
              /* several positions touched in one tx: match on the exact amounts */
              for (const cand of pool2) {
                const nd = argsOf<NpmLiquidityArgs>(NPM_EVENTS, cand);
                if (nd.amount0 === d.amount0 && nd.amount1 === d.amount1) {
                  tokenId = nd.tokenId; break;
                }
              }
            }
            if (tokenId != null) {
              const resolved = await this.ownerOfToken(tokenId);
              const known = this.positions.get(
                ("0x" + tokenId.toString(16).padStart(64, "0")))?.owner;
              owner = resolved === "0x0000000000000000000000000000000000000000"
                ? (known ?? resolved) : resolved;
            }
          } else if (rawOwner.toLowerCase() === STAKER_L) {
            source = "STAKER";
          }

          const key = tokenId != null
            ? (("0x" + tokenId.toString(16).padStart(64, "0")) as Hex)
            : this.positionKey(p.address, rawOwner, tl, tu);

          const amount0: bigint = d.amount0 ?? 0n;
          const amount1: bigint = d.amount1 ?? 0n;
          const valueUsd = this.pricer.lpUsd(p, amount0, amount1);

          let action: string, delta = 0n;
          if (topic === T.Mint) { action = "MINT"; delta = d.amount ?? 0n; }
          else if (topic === T.Burn) { action = "BURN"; delta = -(d.amount ?? 0n); burnAmts.set(txHash + key, { a0: amount0, a1: amount1 }); }
          else { action = "COLLECT"; }

          const episodeId = await this.applyLiquidity(
            { key, tokenId, pool: p, owner, rawOwner, tl, tu, source },
            delta, blk, Number(l.logIndex), valueUsd, txHash, amount0, amount1,
            burnAmts, pendingCloses, client,
          );

          lpRows.push([
            blk.ts, Number(l.blockNumber), Number(l.logIndex), hexToBytea(txHash),
            hexToBytea(p.address), action, hexToBytea(owner), hexToBytea(rawOwner),
            tokenId?.toString() ?? null, tl, tu, delta.toString(),
            amount0.toString(), amount1.toString(), valueUsd, episodeId,
          ]);
          this.lpWritten++;
        }
      }
    }

    /* Order matters and is the fix for the empty-window bug: swaps and their rollups land
       first, THEN the deferred closes read them back, THEN the lp_event rows are written. */
    await this.flushSwaps(swapRows, client);
    for (const pc of pendingCloses) await this.closeEpisode(pc, client);
    await this.flushLp(lpRows, client);
  }

  /* ---------------------------------------------------- position lifecycle */
  private async applyLiquidity(
    ref: { key: Hex; tokenId: bigint | null; pool: PoolRow; owner: Address; rawOwner: Address; tl: number; tu: number; source: string },
    delta: bigint, blk: BlockInfo, logIndex: number, valueUsd: number, txHash: string,
    amount0: bigint, amount1: bigint,
    burnAmts: Map<string, { a0: bigint; a1: bigint }>,
    pendingCloses: PendingClose[],
    client: Q,
  ): Promise<number | null> {
    const k = ref.key;
    let pos = this.positions.get(k);
    if (!pos) {
      pos = {
        key: k, tokenId: ref.tokenId, pool: ref.pool.address, owner: ref.owner,
        tickLower: ref.tl, tickUpper: ref.tu, liquidity: 0n, peak: 0n,
        openedTs: null, openedBlock: null, openedLogIndex: null,
        episodeId: null, source: ref.source, preHistory: false,
      };
      this.positions.set(k, pos);
    }
    pos.owner = ref.owner;

    /* fees are exact when the collect follows the burn in the same tx */
    if (delta === 0n) {
      const b = burnAmts.get(txHash + k);
      const target = this.lastClosed.get(k);
      if (b && target != null && pos.episodeId == null) {
        const fee0 = amount0 - b.a0, fee1 = amount1 - b.a1;
        if (fee0 >= 0n && fee1 >= 0n) {
          const feeUsd = this.pricer.lpUsd(ref.pool, fee0, fee1);
          /* Collect minus Burn is the fee, exactly — but only for the episode that burn closed.
             The old `order by id desc limit 1` for this position_key could land on a different
             episode entirely once a position had been recycled. */
          await q(`update lp_episode set fees_usd=$2, fees_exact=true where id=$1`,
                  [target, feeUsd], client);
        }
      }
      return null;
    }

    const wasZero = pos.liquidity === 0n;
    if (wasZero && delta > 0n) {
      pos.peak = 0n;
      pos.openedTs = blk.ts;
      pos.openedBlock = blk.number;
      pos.openedLogIndex = logIndex;
      const args = [blk.ts, hexToBytea(ref.pool.address), hexToBytea(ref.owner), hexToBytea(k),
        ref.tokenId?.toString() ?? null, ref.tl, ref.tu,
        (ref.tu - ref.tl) / ref.pool.tickSpacing, blk.number, logIndex, "0", valueUsd];
      let rows = await q<{ id: number }>(
        `insert into lp_episode(opened_ts,pool,owner,position_key,token_id,tick_lower,tick_upper,
                                width_ratio,opened_block,opened_log_index,liquidity_peak,
                                notional_open_usd,klass)
         values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'OPEN')
         on conflict (position_key, opened_block, opened_log_index) do nothing
         returning id`, args, client);
      if (!rows.length) {
        /* Conflict means this exact mint log was already applied — a replay. Resume that
           episode. It is keyed on the log index, so a genuine SECOND cycle in the same block
           does not land here; it inserts its own row. */
        rows = await q<{ id: number }>(
          `select id from lp_episode
            where position_key=$1 and opened_block=$2 and opened_log_index=$3`,
          [hexToBytea(k), blk.number, logIndex], client);
      } else {
        this.episodesOpened++;
      }
      pos.episodeId = rows[0]?.id ?? null;
    }

    pos.liquidity += delta;
    if (pos.liquidity < 0n) pos.liquidity = 0n;
    if (pos.liquidity > pos.peak) pos.peak = pos.liquidity;
    const epId = pos.episodeId;

    const dust = pos.peak > 0n
      ? Number(pos.liquidity) <= Number(pos.peak) * DUST
      : true;

    if (delta < 0n && dust && pos.episodeId != null && pos.openedTs && pos.openedBlock != null) {
      pendingCloses.push({
        episodeId: pos.episodeId,
        pool: ref.pool.address,
        tickLower: pos.tickLower, tickUpper: pos.tickUpper,
        peak: pos.peak,
        openedTs: pos.openedTs,
        openedBlock: pos.openedBlock,
        openedLogIndex: pos.openedLogIndex ?? 0,
        closedBlock: blk.number, closedLogIndex: logIndex, closedTs: blk.ts,
        closeUsd: valueUsd,
        poolFee: ref.pool.fee,
        poolTickSpacing: ref.pool.tickSpacing,
        /* snapshot: the pool row keeps mutating as the rest of the batch is decoded */
        poolLiquidity: ref.pool.liquidity,
      });
      this.lastClosed.set(k, pos.episodeId);
      pos.liquidity = 0n;
      pos.episodeId = null;
      pos.openedTs = null;
      pos.openedBlock = null;
      pos.openedLogIndex = null;
    }

    await q(
      `insert into position(position_key,token_id,pool,owner,tick_lower,tick_upper,liquidity,
                            peak_liquidity,opened_ts,opened_block,opened_log_index,last_ts,
                            open_episode_id,source)
       values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       on conflict (position_key) do update set
         owner=excluded.owner, liquidity=excluded.liquidity, peak_liquidity=excluded.peak_liquidity,
         opened_ts=excluded.opened_ts, opened_block=excluded.opened_block,
         opened_log_index=excluded.opened_log_index,
         last_ts=excluded.last_ts, open_episode_id=excluded.open_episode_id`,
      [hexToBytea(k), pos.tokenId?.toString() ?? null, hexToBytea(pos.pool), hexToBytea(pos.owner),
       pos.tickLower, pos.tickUpper, pos.liquidity.toString(), pos.peak.toString(),
       pos.openedTs, pos.openedBlock, pos.openedLogIndex, blk.ts, pos.episodeId, pos.source],
      client,
    );

    if (pos.liquidity === 0n) this.positions.delete(k);
    return epId;
  }

  /* ------------------------------------------------------ window metrics */
  private async closeEpisode(pc: PendingClose, client: Q) {
    const id = pc.episodeId;
    const openedTs = pc.openedTs;
    const durS = Math.max(0, Math.round((pc.closedTs.getTime() - openedTs.getTime()) / 1000));
    const sameBlock = pc.closedBlock === pc.openedBlock;

    /**
     * The window is a (block, log_index) range, not a timestamp range.
     *
     * Every log in a block carries the same timestamp, so bounding by `ts` alone made an atomic
     * JIT — mint and burn in ONE block, the case this tool exists to measure — count every other
     * swap in that block as its own. A position can only earn on swaps ordered strictly between
     * its mint and its burn, and inside a block that ordering is the log index.
     */
    const [mRow] = await q<WindowMetrics>(
      `select coalesce(sum(amount_usd),0)::float8 as window_volume,
              coalesce(sum(amount_usd) filter (
                where least(tick_before,tick_after) <= $4 and greatest(tick_before,tick_after) >= $3
              ),0)::float8 as in_range,
              count(*)::int as swaps,
              count(distinct origin)::int as cps
         from swap
        where pool=$1 and tracked
          and (block_number, log_index) >  ($2::bigint, $5::int)
          and (block_number, log_index) <  ($6::bigint, $7::int)`,
      [hexToBytea(pc.pool), pc.openedBlock, pc.tickLower, pc.tickUpper,
       pc.openedLogIndex, pc.closedBlock, pc.closedLogIndex],
      client,
    );
    const m = invariant(mRow, "window aggregate yields exactly one row");

    /* baseline: mean volume over the trailing 24h scaled to this window length */
    const [b] = await q<BaselineRow>(
      `select coalesce(sum(volume_usd),0)::float8 as v,
              extract(epoch from ($2::timestamptz - min(bucket)))::float8 as span_s
         from bucket_60
        where pool=$1 and bucket >= $2::timestamptz - interval '24 hours' and bucket < $2`,
      [hexToBytea(pc.pool), openedTs],
      client,
    );
    /* rate over the history we actually have; below an hour of coverage the
       ratio is not meaningful and we store null rather than a made-up number */
    const spanS = Math.max(0, b?.span_s ?? 0);
    const haveEnough = spanS >= 3600;
    /**
     * A same-block position has durS = 0, so the rate term is 0 and the old `Math.max(1e-6, …)`
     * floor turned every atomic JIT into `window_volume × 1e6` — a $2k window read as a 2-billion-×
     * spike, and at ≥$1M it overflowed the column and killed the batch. There is no meaningful
     * "expected volume in zero seconds", so the honest answer is null, exactly as for thin history.
     */
    const baseline = haveEnough && durS > 0 && b ? Math.max(1e-6, (b.v / spanS) * durS) : null;
    const spike = baseline != null ? clampNumeric(m.window_volume / baseline) : null;

    /**
     * poolLiquidity is 0 for a pool discovered through a Mint whose slot0()/liquidity() read
     * failed, and for one with genuinely no active liquidity. Falling back to a divisor of 1 made
     * dominance the raw uint128 peak (~1e18), overflowing numeric and stalling the indexer on a
     * retry loop. Null is the truthful value: we do not know the pool's liquidity.
     */
    const poolLiq = pc.poolLiquidity > 0n ? Number(pc.poolLiquidity) : null;
    const dominance = poolLiq != null ? clampNumeric(Number(pc.peak) / poolLiq) : null;
    const share = dominance != null ? dominance / (1 + dominance) : 0;

    const [cur] = await q<EpisodeFeeRow>("select fees_usd, fees_exact, notional_open_usd from lp_episode where id=$1", [id], client);
    const feesExact = cur?.fees_exact ?? false;
    const feesUsd = feesExact && cur
      ? Number(cur.fees_usd ?? 0)
      : m.in_range * (pc.poolFee / 1e6) * share;

    const notionalOpen = Number(cur?.notional_open_usd ?? 0) || pc.closeUsd;
    const fpcs = feesUsd / Math.max(1, notionalOpen * Math.max(1, durS));
    const widthRatio = (pc.tickUpper - pc.tickLower) / pc.poolTickSpacing;

    let klass: string;
    if (m.swaps === 0) {
      /* minted and burned without a single swap crossing it: captured nothing */
      klass = "NO_CAPTURE";
    } else if (sameBlock) {
      /* genuinely atomic: one block, one bundle. Not "durS <= 1", which at 526ms blocks also
         swallowed mint-in-N / burn-in-N+1 — two blocks, which no single bundle can span. */
      klass = "ATOMIC_JIT";
    } else if (durS <= 2) {
      klass = (dominance ?? 0) >= 2 && feesUsd > 0 ? "FAST_JIT" : "SHORT_LIVED";
    } else if (durS <= 60) klass = "SHORT_LIVED";
    else if (durS <= 21600) klass = "EPISODIC";
    else klass = "PASSIVE";

    const score = Math.max(0, Math.min(9.9,
      1.7 * Math.log10(1 + (dominance ?? 0)) +
      1.5 * share +
      0.9 * Math.log10(1 + fpcs * 1e6) +
      1.2 * Math.min(1, (spike ?? 1) / 10) -
      0.9 * Math.min(1, widthRatio / 50)));

    await q(
      `update lp_episode set
         closed_ts=$2, duration_s=$3, closed_block=$4, closed_log_index=$20, liquidity_peak=$5,
         notional_close_usd=$6, fees_usd=$7, window_volume_usd=$8, in_range_volume_usd=$9,
         swap_count=$10, distinct_counterparties=$11, baseline_volume_usd=$12, spike_ratio=$13,
         dominance=$14, fee_capture_share=$15, fee_per_capital_sec=$16, width_ratio=$17,
         klass=$18, score=$19
       where id=$1`,
      [id, pc.closedTs, durS, pc.closedBlock, pc.peak.toString(), pc.closeUsd, feesUsd,
       m.window_volume, m.in_range, m.swaps, m.cps, baseline, spike,
       dominance, share, fpcs, widthRatio, klass, score, pc.closedLogIndex],
      client,
    );
    this.episodesClosed++;
  }

  /* ------------------------------------------------------------ bulk write */

  /**
   * Swaps first, and the rollups derived from what the INSERT actually accepted.
   *
   * The rollups are additive (`volume_usd = volume_usd + excluded.volume_usd`), so computing them
   * from the decoded batch double-counted on any replay: the LP-event replay guard drops lp_event
   * rows it has already seen but never dropped swaps, so a batch retried after a connection died
   * mid-COMMIT re-added every swap's volume to bucket_60, bucket_3600 and pool.total_volume_usd,
   * permanently inflating the chart, the 24h rail and every spike baseline. `on conflict do nothing
   * returning` names exactly the rows that landed this time, which makes the rollups exactly-once.
   */
  private async flushSwaps(swapRows: Param[][], client: Q) {
    if (!swapRows.length) return;

    type Landed = { ts: Date; pool: Buffer; amount_usd: string | null; fee_usd: string | null;
                    origin: Buffer; sqrt_price_x96: string; tracked: boolean };
    const landed: Landed[] = [];

    for (const chunk of chunked(swapRows, INSERT_CHUNK_ROWS)) {
      const cols = 17;
      const values = chunk.map((_, i) =>
        `(${Array.from({ length: cols }, (_, j) => `$${i * cols + j + 1}`).join(",")})`).join(",");
      landed.push(...await q<Landed>(
        `insert into swap(ts,block_number,log_index,tx_hash,pool,sender,recipient,origin,
                          amount0,amount1,sqrt_price_x96,liquidity,tick_before,tick_after,
                          amount_usd,fee_usd,tracked)
         values ${values} on conflict do nothing
         returning ts, pool, amount_usd, fee_usd, origin, sqrt_price_x96, tracked`,
        chunk.flat(), client));
    }
    this.swapsWritten += landed.length;

    /* rebuild the minute buckets from the rows that were actually inserted */
    const buckets = new Map<string, { pool: Buffer; bucket: Date; vol: number; fees: number;
                                      swaps: number; traders: Set<string>; close: string }>();
    for (const r of landed) {
      const usd = Number(r.amount_usd ?? 0);
      if (!r.tracked || !(usd > 0)) continue;
      const b = new Date(Math.floor(r.ts.getTime() / 60000) * 60000);
      const key = r.pool.toString("hex") + "|" + b.getTime();
      let e = buckets.get(key);
      if (!e) {
        e = { pool: r.pool, bucket: b, vol: 0, fees: 0, swaps: 0,
              traders: new Set<string>(), close: r.sqrt_price_x96 };
        buckets.set(key, e);
      }
      e.vol += usd; e.fees += Number(r.fee_usd ?? 0); e.swaps++;
      e.traders.add(r.origin.toString("hex")); e.close = r.sqrt_price_x96;
    }

    for (const e of buckets.values()) {
      const hourly = new Date(Math.floor(e.bucket.getTime() / 3600000) * 3600000);
      for (const [table, bucket] of [["bucket_60", e.bucket], ["bucket_3600", hourly]] as const) {
        await q(
          `insert into ${table}(bucket,pool,volume_usd,fees_usd,swaps,traders,close_sqrt)
           values($1,$2,$3,$4,$5,$6,$7)
           on conflict (pool,bucket) do update set
             volume_usd=${table}.volume_usd+excluded.volume_usd,
             fees_usd=${table}.fees_usd+excluded.fees_usd,
             swaps=${table}.swaps+excluded.swaps,
             traders=greatest(${table}.traders, excluded.traders),
             close_sqrt=excluded.close_sqrt`,
          [bucket, e.pool, e.vol, e.fees, e.swaps, e.traders.size, e.close],
          client);
      }
      await q(
        `update pool set total_volume_usd=total_volume_usd+$2, total_fees_usd=total_fees_usd+$3,
                         swap_count=swap_count+$4, sqrt_price_x96=$5
          where address=$1`,
        [e.pool, e.vol, e.fees, e.swaps, e.close], client);
    }
  }

  private async flushLp(lpRows: Param[][], client: Q) {
    if (!lpRows.length) return;
    for (const chunk of chunked(lpRows, INSERT_CHUNK_ROWS)) {
      const cols = 16;
      const values = chunk.map((_, i) =>
        `(${Array.from({ length: cols }, (_, j) => `$${i * cols + j + 1}`).join(",")})`).join(",");
      await q(
        `insert into lp_event(ts,block_number,log_index,tx_hash,pool,action,owner,raw_owner,
                              token_id,tick_lower,tick_upper,liquidity_delta,amount0,amount1,
                              value_usd,episode_id)
         values ${values} on conflict do nothing`,
        chunk.flat(), client);
    }
  }

  /** Persist current pool state so a restart resumes with correct prices. */
  async persistPoolState(client: Q) {
    for (const p of this.reg.pools.values()) {
      await q(`update pool set sqrt_price_x96=$2, tick=$3, liquidity=$4 where address=$1`,
        [hexToBytea(p.address), p.sqrtPriceX96.toString(), p.tick, p.liquidity.toString()], client);
    }
  }
}
