import Fastify from "fastify";
import cors from "@fastify/cors";
import fastifyStatic from "@fastify/static";
import path from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { q, hexToBytea, byteaToHex, getMeta, preflight, pool as pgPool, type Param } from "../../shared/src/db.ts";
import { RpcPool } from "../../shared/src/rpc.ts";
import { env, rpcUrls } from "../../shared/src/config.ts";
import { createLogger } from "../../shared/src/logger.ts";
import { HttpishError, truncateError } from "../../shared/src/errors.ts";
import { invariant } from "../../shared/src/invariant.ts";
import { BLOCK_MS } from "../../shared/src/chain.ts";

const cfg = env();
const log = createLogger({ name: "api", level: cfg.LOG_LEVEL });
const PORT = cfg.apiPort;

await preflight("api");

const app = Fastify({ logger: false, bodyLimit: 64 * 1024 });
await app.register(cors, { origin: true });

const rpc = new RpcPool(rpcUrls());

/* ------------------------------------------------------------- validation */
/**
 * Every query string is `unknown` until one of these parses it, and downstream code trusts the
 * type. Before this, `Number(qs.from)` on a missing or junk param produced NaN, which became
 * `new Date(NaN)` and then `Invalid Date` in the SQL parameter — Postgres rejected it with a
 * 500 that told the caller nothing. Parse once, at the boundary, and 400 with the field path.
 */
const hexAddress = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "must be a 0x-prefixed 20-byte address");
/**
 * Epoch seconds, floored rather than rejected.
 *
 * The console's clock advances by a fractional delta every animation frame, so a viewport edge
 * arrives as `1787671227.6267006`. Sub-second precision is meaningless for a bucket query, and
 * 400-ing a live chart over it would be pedantry, not validation — so coerce, bound, and floor.
 * Non-numeric input is still rejected.
 */
const epochSeconds = z.coerce.number().min(0).max(4_102_444_800).transform(Math.floor);

const RangeSchema = z.object({
  from: epochSeconds,
  to: epochSeconds,
  pool: hexAddress.optional(),
}).refine((v) => v.to >= v.from, { error: "`to` must not be before `from`", path: ["to"] });

const SeriesQuerySchema = RangeSchema.safeExtend({
  step: z.coerce.number().int().min(1).max(86_400).default(60),
});

const PositionsQuerySchema = RangeSchema.safeExtend({
  max_duration_s: z.coerce.number().int().min(0).optional(),
  min_spike: z.coerce.number().min(0).optional(),
  min_notional: z.coerce.number().min(0).default(0),
  class: z.string().max(200).optional(),
  owner: hexAddress.optional(),
  include_open: z.enum(["0", "1"]).default("1"),
  limit: z.coerce.number().int().min(1).max(2000).default(800),
});

const LedgerQuerySchema = RangeSchema.safeExtend({
  limit: z.coerce.number().int().min(1).max(500).default(150),
  origin: hexAddress.optional(),
  owner: hexAddress.optional(),
});

const IdParamSchema = z.object({ id: z.coerce.number().int().positive() });
const AddrParamSchema = z.object({ addr: hexAddress });

/* ----------------------------------------------------------- error funnel */
/**
 * Exactly one terminal handler. It is the only place that decides what a caller sees, which is
 * what makes "no stack trace, no RPC URL, no SQL ever reaches a client" checkable in one spot
 * rather than hoped for at every throw site.
 */
app.setErrorHandler((err, req, reply) => {
  if (err instanceof z.ZodError) {
    const issues = err.issues.map((i) => ({ path: i.path.join(".") || "(root)", message: i.message }));
    log.warn({ url: req.url, issues: JSON.stringify(issues) }, "validation failed");
    return reply.code(400).send({ error: "VALIDATION", issues });
  }
  if (err instanceof HttpishError) {
    if (err.status >= 500) log.error({ url: req.url, err }, "request failed");
    return reply.code(err.status).send({ error: err.code, ...(err.details !== undefined ? { details: err.details } : {}) });
  }
  /* Fastify's own 4xx (malformed JSON, body too large) already carries a status; pass it
     through with its code but never its message, which can quote the offending payload. */
  const fastifyish = err as { statusCode?: unknown; code?: unknown };
  if (typeof fastifyish.statusCode === "number" && fastifyish.statusCode >= 400 && fastifyish.statusCode < 500) {
    const code = typeof fastifyish.code === "string" ? fastifyish.code : "BAD_REQUEST";
    return reply.code(fastifyish.statusCode).send({ error: code });
  }
  log.error({ url: req.url, err }, "unhandled");
  return reply.code(500).send({ error: "INTERNAL" });
});

/**
 * Serve the built console from the same origin as the API.
 *
 * This is not a convenience — `apps/web/src/app.ts` opens with `const API = ""` and every call,
 * including the EventSource on /v1/stream, is a RELATIVE path. In development the Vite dev server
 * proxies /v1 here; in production there is no proxy, so the API has to be the origin or the whole
 * console 404s. If dist/web is absent (dev, or an API-only deploy) this is simply skipped and
 * /v1/* still works.
 */
const WEB_DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../dist/web");
const hasWeb = existsSync(path.join(WEB_DIST, "index.html"));
if (hasWeb) {
  await app.register(fastifyStatic, { root: WEB_DIST, prefix: "/", index: ["index.html"] });
  log.info({ root: WEB_DIST }, "serving console");
} else {
  log.warn({ root: WEB_DIST }, "no built console — run `pnpm build:web`; /v1/* still served");
}

app.setNotFoundHandler((req, reply) => {
  /* API paths must 404 as JSON. Anything else is a console route, so hand back index.html and let
     the client render — without this a refresh on a deep link returns the JSON 404. */
  if (req.url.startsWith("/v1/") || !hasWeb) {
    return reply.code(404).send({ error: "NOT_FOUND", path: req.url });
  }
  return reply.sendFile("index.html");
});


/* ------------------------------------------------------------- row shapes */
/**
 * The SELECT lists, written next to the queries that produce them. bytea arrives as Buffer and
 * numeric arrives as a STRING (db.ts pins the type parser so money never becomes a float), which
 * is why every money field below is `string | null` and passes through `num()` at the edge.
 */
type Count = { n: number };
type MaxTs = { t: Date | null };
type MinTs = { t0: Date | null };

type PoolListRow = {
  address: Buffer; fee: number; tick_spacing: number; sqrt_price_x96: string | null;
  tick: number | null; liquidity: string | null;
  total_volume_usd: string | null; total_fees_usd: string | null; swap_count: number;
  s0: string; d0: number; s1: string; d1: number;
  vol24: number; open_now: number;
};

type SeriesRow = {
  t: number; volume: number; fees: number; swaps: number; traders: number;
  close_sqrt: string | null;
};

type EpisodeRow = {
  id: number; pool: Buffer; owner: Buffer; position_key: Buffer; token_id: string | null;
  opened_ts: Date; closed_ts: Date | null;
  opened_block: number; closed_block: number | null;
  opened_log_index: number | null; closed_log_index: number | null;
  duration_s: number | null; tick_lower: number; tick_upper: number; width_ratio: string | null;
  notional_open_usd: string | null; notional_close_usd: string | null;
  fees_usd: string | null; fees_exact: boolean;
  window_volume_usd: string | null; in_range_volume_usd: string | null;
  swap_count: number | null; distinct_counterparties: number | null;
  spike_ratio: string | null; dominance: string | null;
  fee_capture_share: string | null; fee_per_capital_sec: string | null;
  remint_ratio: string | null; klass: string; score: string | null;
  s0: string; s1: string; fee: number; tick_spacing: number;
  pool_liquidity?: string | null; live_peak?: string | null;
};

type CounterpartyRow = { addr: string; usd: number; n: number };
type WindowMetrics = { window_volume: number; in_range: number; swaps: number; cps: number };
type PositionSwapRow = {
  block_number: number; log_index: number; ts: Date; tx: string; origin: string;
  amount0: string; amount_usd: string | null; tick_before: number; tick_after: number;
  in_range: boolean;
};
type EpisodeEventRow = { ts: Date; action: string; tx: string; value_usd: string | null; liquidity_delta: string };

type SwapLedgerRow = {
  ts: Date; block_number: number; log_index: number; tx_hash: Buffer; pool: Buffer; origin: Buffer;
  amount0: string; amount1: string; amount_usd: string | null; tick_after: number;
  sqrt_price_x96: string; s0: string; s1: string; d0: number; d1: number;
};

type LpLedgerRow = {
  ts: Date; block_number: number; tx_hash: Buffer; pool: Buffer; action: string;
  owner: Buffer; token_id: string | null; episode_id: number | null;
  tick_lower: number | null; tick_upper: number | null; tick_spacing: number;
  value_usd: string | null; liquidity_delta: string; s0: string; s1: string;
};

type WalletAgg = { n: number; notional: number; fees: number; median_dur: string | null };

type SseSwapRow = {
  block_number: number; log_index: number; ts: Date; pool: Buffer; origin: Buffer;
  amount0: string; amount_usd: string | null; tx_hash: Buffer; s0: string; s1: string;
};
type SseEpisodeRow = {
  id: number; pool: Buffer; owner: Buffer; opened_ts: Date; closed_ts: Date | null;
  duration_s: number | null; klass: string; notional_open_usd: string | null;
  window_volume_usd: string | null; swap_count: number | null; spike_ratio: string | null;
  score: string | null;
};
type MaxBlock = { b: number; l: number };
type MaxId = { e: number };

const hx = (b: Buffer | string | null) => byteaToHex(b);
const secs = (t: Date | null) => (t instanceof Date ? Math.floor(t.getTime() / 1000) : null);
const num = (v: string | number | null) => (v == null ? null : Number(v));
/** price of token0 in token1, decimals-adjusted */
const priceFromSqrt = (sq: string | null, d0: number, d1: number) => {
  if (!sq) return null;
  const s = Number(sq) / 2 ** 96;
  return s * s * 10 ** (d0 - d1);
};

/* ------------------------------------------------------------------ health */
app.get("/v1/health", async () => {
  /* An aggregate with no GROUP BY always returns exactly one row, so invariant() is the honest
     way to discharge noUncheckedIndexedAccess here — not a `!` that hides a schema change. */
  const one = "aggregate yields exactly one row";
  const swaps = invariant((await q<Count>("select count(*)::int n from swap"))[0], one).n;
  const eps = invariant((await q<Count>("select count(*)::int n from lp_episode"))[0], one).n;
  const open = invariant((await q<Count>("select count(*)::int n from lp_episode where closed_ts is null"))[0], one).n;
  const t = invariant((await q<MaxTs>("select max(ts) t from swap"))[0], one).t;
  const t0 = invariant((await q<MinTs>("select min(ts) t0 from swap"))[0], one).t0;
  const watermark = await getMeta<number>("watermark");
  let head: number | null = null;
  try { head = await rpc.blockNumber(); } catch { /* offline */ }
  return {
    ok: true,
    watermark, head,
    lagBlocks: head && watermark ? head - watermark : null,
    lastSwapTs: secs(t),
    dataStartTs: secs(t0),
    secondsSinceLastSwap: t ? Math.round((Date.now() - new Date(t).getTime()) / 1000) : null,
    swaps, episodes: eps, openPositions: open,
    rpc: rpc.status,
    blockMs: BLOCK_MS,
  };
});

/* ------------------------------------------------------------------- pools */
app.get("/v1/pools", async () => {
  const rows = await q<PoolListRow>(
    `select p.address, p.fee, p.tick_spacing, p.sqrt_price_x96, p.tick, p.liquidity,
            p.total_volume_usd, p.total_fees_usd, p.swap_count,
            t0.symbol s0, t0.decimals d0, t1.symbol s1, t1.decimals d1,
            coalesce(v24.v,0)::float8 vol24,
            coalesce(o.n,0)::int open_now
       from pool p
       join token t0 on t0.address = p.token0
       join token t1 on t1.address = p.token1
       left join lateral (
         select sum(volume_usd) v from bucket_60
          where pool = p.address and bucket > now() - interval '24 hours') v24 on true
       left join lateral (
         select count(*) n from lp_episode
          where pool = p.address and closed_ts is null) o on true
      where p.create2_ok
      order by coalesce(v24.v,0) desc, p.swap_count desc`);
  return rows.map((r) => ({
    address: hx(r.address),
    pair: `${r.s0} / ${r.s1}`,
    token0: r.s0, token1: r.s1, decimals0: r.d0, decimals1: r.d1,
    fee: r.fee, feeLabel: `${r.fee / 10000}%`, tickSpacing: r.tick_spacing,
    tick: r.tick, sqrtPriceX96: r.sqrt_price_x96, liquidity: r.liquidity,
    volume24hUsd: r.vol24, totalVolumeUsd: num(r.total_volume_usd),
    swapCount: r.swap_count, openPositions: r.open_now,
  }));
});

/* ------------------------------------------------------- series (rollups) */
app.get("/v1/series", async (req) => {
  const qs = SeriesQuerySchema.parse(req.query);
  const from = new Date(qs.from * 1000);
  const to = new Date(qs.to * 1000);
  const step = qs.step;
  const pool = qs.pool ? hexToBytea(qs.pool) : null;

  /* pick the coarsest source that still resolves the requested step */
  const src = step >= 3600 ? "bucket_3600" : "bucket_60";
  const rows = await q<SeriesRow>(
    `select extract(epoch from date_bin($1::interval, bucket, to_timestamp(0)))::bigint as t,
            sum(volume_usd)::float8 as volume,
            sum(fees_usd)::float8   as fees,
            sum(swaps)::int         as swaps,
            max(traders)::int       as traders,
            (array_agg(close_sqrt order by bucket desc))[1] as close_sqrt
       from ${src}
      where bucket >= $2 and bucket < $3
        ${pool ? "and pool = $4" : ""}
      group by 1 order by 1`,
    pool ? [`${step} seconds`, from, to, pool] : [`${step} seconds`, from, to]);

  return { step, buckets: rows.map((r) => ({
    t: r.t, volume: r.volume, fees: r.fees,
    swaps: r.swaps, traders: r.traders, closeSqrt: r.close_sqrt,
  })) };
});

/* --------------------------------------------------------------- positions */
/**
 * The chart's primary query. The time gap is a WHERE clause on duration_s —
 * it never touches the write path, so changing it is an index scan, not a rebuild.
 */
app.get("/v1/positions", async (req) => {
  const qs = PositionsQuerySchema.parse(req.query);
  const from = new Date(qs.from * 1000);
  const to = new Date(qs.to * 1000);
  const maxDur = qs.max_duration_s ?? null;
  const minSpike = qs.min_spike ?? null;
  const minNotional = qs.min_notional;
  const classes: string[] | null = qs.class ? qs.class.split(",").filter(Boolean) : null;
  const includeOpen = qs.include_open !== "0";
  const limit = qs.limit;
  const pool = qs.pool ? hexToBytea(qs.pool) : null;
  const owner = qs.owner ? hexToBytea(qs.owner) : null;

  const p: Param[] = [from, to, minNotional, limit];
  const cond: string[] = [
    /* overlap, not containment: a bar straddling the edge must still render */
    "(coalesce(e.closed_ts, now()) >= $1 and e.opened_ts <= $2)",
    "coalesce(e.notional_open_usd,0) >= $3",
    "not e.pre_history",
    /* Episodes closed by the pre-fix engine computed their window before the batch's own swaps
       were flushed, so every same-block position recorded swap_count 0 / $0 volume and was
       classified NO_CAPTURE. The numbers are wrong and unrecoverable, so they are excluded here
       rather than served alongside correct ones. The rows are still in the table (migration 003
       marks them) if you want to look at what the old engine produced. */
    "not e.pre_fix",
  ];
  if (pool) { p.push(pool); cond.push(`e.pool = $${p.length}`); }
  if (owner) { p.push(owner); cond.push(`e.owner = $${p.length}`); }

  const closedCond = [...cond];
  if (maxDur != null) { p.push(maxDur); closedCond.push(`e.duration_s <= $${p.length}`); }
  if (minSpike != null) { p.push(minSpike); closedCond.push(`(e.spike_ratio is null or e.spike_ratio >= $${p.length})`); }
  if (classes) { p.push(classes); closedCond.push(`e.klass = any($${p.length})`); }

  const openCond = [...cond, "e.closed_ts is null"];

  const sql = `
    select e.*, t0.symbol s0, t1.symbol s1, pl.fee, pl.tick_spacing
      from lp_episode e
      join pool pl on pl.address = e.pool
      join token t0 on t0.address = pl.token0
      join token t1 on t1.address = pl.token1
     where (
       (e.closed_ts is not null and ${closedCond.join(" and ")})
       ${includeOpen ? `or (${openCond.join(" and ")})` : ""}
     )
     order by e.opened_ts desc
     limit $4`;

  const rows = await q<EpisodeRow>(sql, p);
  return {
    positions: rows.map((r) => ({
      id: r.id,
      pool: hx(r.pool), pair: `${r.s0} / ${r.s1}`, feeLabel: `${r.fee / 10000}%`,
      owner: hx(r.owner), positionKey: hx(r.position_key), tokenId: r.token_id,
      openedTs: secs(r.opened_ts), closedTs: secs(r.closed_ts),
      openedBlock: r.opened_block, closedBlock: r.closed_block,
      durationS: r.duration_s, isOpen: r.closed_ts == null,
      tickLower: r.tick_lower, tickUpper: r.tick_upper, widthRatio: num(r.width_ratio),
      notionalOpenUsd: num(r.notional_open_usd), notionalCloseUsd: num(r.notional_close_usd),
      feesUsd: num(r.fees_usd), feesExact: r.fees_exact,
      windowVolumeUsd: num(r.window_volume_usd), inRangeVolumeUsd: num(r.in_range_volume_usd),
      swapCount: r.swap_count, counterparties: r.distinct_counterparties,
      spikeRatio: num(r.spike_ratio), dominance: num(r.dominance),
      feeCaptureShare: num(r.fee_capture_share), feePerCapitalSec: num(r.fee_per_capital_sec),
      remintRatio: num(r.remint_ratio), klass: r.klass, score: num(r.score),
    })),
  };
});

app.get("/v1/positions/:id", async (req) => {
  const { id } = IdParamSchema.parse(req.params);
  const [e] = await q<EpisodeRow>(
    `select e.*, t0.symbol s0, t1.symbol s1, pl.fee, pl.tick_spacing,
            pl.liquidity pool_liquidity,
            coalesce(pos.peak_liquidity, e.liquidity_peak) live_peak
       from lp_episode e join pool pl on pl.address=e.pool
       join token t0 on t0.address=pl.token0 join token t1 on t1.address=pl.token1
       left join position pos on pos.position_key = e.position_key
      where e.id=$1`, [id]);
  if (!e) throw new HttpishError(404, "NOT_FOUND", `no episode ${id}`);

  const isOpen = e.closed_ts == null;
  const end = e.closed_ts ?? new Date();

  /**
   * The window, as a (block, log_index) range — the same grain closeEpisode uses.
   *
   * An OPEN episode has no upper bound yet, so it runs to the head. Bounding by timestamp here
   * (which this endpoint used to do) disagreed with the stored `swap_count` for any position that
   * opened or closed mid-block, and every log in a block shares one `ts`.
   */
  const HEAD_BLOCK = 2_147_483_647;
  const winArgs: Param[] = [
    e.pool, e.opened_block, e.opened_log_index ?? 0,
    isOpen ? HEAD_BLOCK : e.closed_block, isOpen ? 0 : (e.closed_log_index ?? 0),
  ];
  const WINDOW = `pool = $1 and tracked
      and (block_number, log_index) > ($2::bigint, $3::int)
      and (block_number, log_index) < ($4::bigint, $5::int)`;

  /**
   * Live window metrics.
   *
   * `swap_count`, `window_volume_usd`, `dominance` and friends are written to the episode row only
   * at close, so an open position served frozen NULLs — while the counterparty block below was
   * always computed live. The drawer showed "SWAPS 0" next to a counterparty with 29 swaps. For an
   * open episode we compute them here instead, which is what its "running totals" banner claims.
   */
  const [liveRow] = isOpen
    ? await q<WindowMetrics>(
        `select coalesce(sum(amount_usd),0)::float8 as window_volume,
                coalesce(sum(amount_usd) filter (
                  where least(tick_before,tick_after) <= $7 and greatest(tick_before,tick_after) >= $6
                ),0)::float8 as in_range,
                count(*)::int as swaps,
                count(distinct origin)::int as cps
           from swap where ${WINDOW}`,
        [...winArgs, e.tick_lower, e.tick_upper])
    : [undefined];

  /* Peak liquidity is only stamped onto the episode at close; while open it lives on `position`. */
  const poolLiq = Number(e.pool_liquidity ?? 0);
  const peak = Number(e.live_peak ?? 0);
  const liveDominance = isOpen && poolLiq > 0 ? peak / poolLiq : null;
  const liveShare = liveDominance != null ? liveDominance / (1 + liveDominance) : null;
  const liveFees = liveRow && liveShare != null
    ? liveRow.in_range * (e.fee / 1e6) * liveShare
    : null;

  const cps = await q<CounterpartyRow>(
    `select encode(origin,'hex') addr, sum(amount_usd)::float8 usd, count(*)::int n
       from swap where ${WINDOW}
      group by 1 order by 2 desc limit 8`, winArgs);

  /** The position's own swaps, newest first, capped — the drawer lists these. */
  const SWAP_LIMIT = 300;
  const swaps = await q<PositionSwapRow>(
    `select block_number, log_index, ts, encode(tx_hash,'hex') tx, encode(origin,'hex') origin,
            amount0, amount_usd, tick_before, tick_after,
            (least(tick_before,tick_after) <= $7 and greatest(tick_before,tick_after) >= $6) in_range
       from swap where ${WINDOW}
      order by block_number desc, log_index desc limit $8`,
    [...winArgs, e.tick_lower, e.tick_upper, SWAP_LIMIT]);

  /* lp_event carries no position_key — the position's identity has to be spelled out
     the same way engine.ts derives that key: the tokenId for an NPM position, and
     (pool, rawOwner, tickLower, tickUpper) for a wallet that hit the pool directly.
     episode_id alone is not enough: COLLECT lands with a null episode_id, and that is
     the event carrying the fees. */
  const events = await q<EpisodeEventRow>(
    `select ts, action, encode(tx_hash,'hex') tx, value_usd, liquidity_delta
       from lp_event
      where (episode_id = $1
             or ($2::numeric is not null and token_id = $2)
             or ($2::numeric is null and pool = $3 and raw_owner = $4
                 and tick_lower = $5 and tick_upper = $6))
        /* Bounded to THIS episode's lifetime. Without it a recycled position key returned every
           LP event it had ever produced, presented as this episode's transaction list. */
        and ts >= $7 and ts <= $8
      order by ts, log_index`,
    [id, e.token_id, e.pool, e.owner, e.tick_lower, e.tick_upper, e.opened_ts, end]);

  return {
    position: {
      id: e.id, pool: hx(e.pool), pair: `${e.s0} / ${e.s1}`, feeLabel: `${e.fee / 10000}%`,
      owner: hx(e.owner), tokenId: e.token_id,
      openedTs: secs(e.opened_ts), closedTs: secs(e.closed_ts),
      openedBlock: e.opened_block, closedBlock: e.closed_block,
      durationS: e.duration_s, isOpen,
      tickLower: e.tick_lower, tickUpper: e.tick_upper, widthRatio: num(e.width_ratio),
      notionalOpenUsd: num(e.notional_open_usd), notionalCloseUsd: num(e.notional_close_usd),
      feesUsd: isOpen ? liveFees : num(e.fees_usd),
      feesExact: isOpen ? false : e.fees_exact,
      windowVolumeUsd: liveRow ? liveRow.window_volume : num(e.window_volume_usd),
      inRangeVolumeUsd: liveRow ? liveRow.in_range : num(e.in_range_volume_usd),
      swapCount: liveRow ? liveRow.swaps : e.swap_count,
      counterparties: liveRow ? liveRow.cps : e.distinct_counterparties,
      spikeRatio: num(e.spike_ratio),
      dominance: isOpen ? liveDominance : num(e.dominance),
      feeCaptureShare: isOpen ? liveShare : num(e.fee_capture_share),
      feePerCapitalSec: num(e.fee_per_capital_sec),
      remintRatio: num(e.remint_ratio), klass: e.klass, score: num(e.score),
      /** true when the numbers above were computed live rather than read off a closed episode. */
      metricsLive: isOpen,
    },
    counterparties: cps.map((c) => ({ address: "0x" + c.addr, usd: c.usd, swaps: c.n })),
    swaps: swaps.map((r) => ({
      ts: secs(r.ts), block: r.block_number, logIndex: r.log_index,
      tx: "0x" + r.tx, trader: "0x" + r.origin,
      side: BigInt(r.amount0) > 0n ? "SELL" : "BUY",
      amountUsd: num(r.amount_usd), inRange: r.in_range,
      tickBefore: r.tick_before, tickAfter: r.tick_after,
    })),
    swapsTruncated: swaps.length === SWAP_LIMIT,
    events: events.map((v) => ({
      ts: secs(v.ts), action: v.action, tx: "0x" + v.tx,
      valueUsd: num(v.value_usd), liquidityDelta: v.liquidity_delta,
    })),
  };
});

/* ------------------------------------------------------------- raw ledgers */
app.get("/v1/swaps", async (req) => {
  const qs = LedgerQuerySchema.parse(req.query);
  const p: Param[] = [new Date(qs.from * 1000), new Date(qs.to * 1000), qs.limit];
  let where = "s.ts >= $1 and s.ts <= $2";
  if (qs.pool) { p.push(hexToBytea(qs.pool)); where += ` and s.pool = $${p.length}`; }
  if (qs.origin) { p.push(hexToBytea(qs.origin)); where += ` and s.origin = $${p.length}`; }
  const rows = await q<SwapLedgerRow>(
    `select s.ts, s.block_number, s.log_index, s.tx_hash, s.pool, s.origin,
            s.amount0, s.amount1, s.amount_usd, s.tick_after, s.sqrt_price_x96,
            t0.symbol s0, t1.symbol s1, t0.decimals d0, t1.decimals d1
       from swap s join pool p on p.address=s.pool
       join token t0 on t0.address=p.token0 join token t1 on t1.address=p.token1
      where ${where} order by s.ts desc, s.log_index desc limit $3`, p);
  return { swaps: rows.map((r) => ({
    ts: secs(r.ts), block: r.block_number, tx: hx(r.tx_hash),
    pool: hx(r.pool), pair: `${r.s0} / ${r.s1}`,
    trader: hx(r.origin),
    side: BigInt(r.amount0) > 0n ? "SELL" : "BUY",
    amountUsd: num(r.amount_usd), tick: r.tick_after,
    price: priceFromSqrt(r.sqrt_price_x96, r.d0, r.d1),
  })) };
});

app.get("/v1/lp-events", async (req) => {
  const qs = LedgerQuerySchema.parse(req.query);
  const p: Param[] = [new Date(qs.from * 1000), new Date(qs.to * 1000), qs.limit];
  let where = "l.ts >= $1 and l.ts <= $2";
  if (qs.pool) { p.push(hexToBytea(qs.pool)); where += ` and l.pool = $${p.length}`; }
  if (qs.owner) { p.push(hexToBytea(qs.owner)); where += ` and l.owner = $${p.length}`; }
  const rows = await q<LpLedgerRow>(
    `select l.*, t0.symbol s0, t1.symbol s1, pl.tick_spacing
       from lp_event l join pool pl on pl.address=l.pool
       join token t0 on t0.address=pl.token0 join token t1 on t1.address=pl.token1
      where ${where} order by l.ts desc, l.log_index desc limit $3`, p);
  return { events: rows.map((r) => ({
    ts: secs(r.ts), block: r.block_number, tx: hx(r.tx_hash),
    pool: hx(r.pool), pair: `${r.s0} / ${r.s1}`, action: r.action,
    owner: hx(r.owner), tokenId: r.token_id, episodeId: r.episode_id,
    tickLower: r.tick_lower, tickUpper: r.tick_upper, tickSpacing: r.tick_spacing,
    valueUsd: num(r.value_usd), liquidityDelta: r.liquidity_delta,
  })) };
});

/* ----------------------------------------------------------------- wallet */
app.get("/v1/wallets/:addr", async (req) => {
  const { addr: addrHex } = AddrParamSchema.parse(req.params);
  const addr = hexToBytea(addrHex);
  const rows = await q<EpisodeRow>(
    `select e.*, t0.symbol s0, t1.symbol s1, pl.fee
       from lp_episode e join pool pl on pl.address=e.pool
       join token t0 on t0.address=pl.token0 join token t1 on t1.address=pl.token1
      where e.owner=$1 order by e.opened_ts desc limit 200`, [addr]);
  const [aggRow] = await q<WalletAgg>(
    `select count(*)::int n,
            coalesce(sum(notional_open_usd),0)::float8 notional,
            coalesce(sum(fees_usd),0)::float8 fees,
            percentile_cont(0.5) within group (order by duration_s) as median_dur
       from lp_episode where owner=$1 and closed_ts is not null`, [addr]);
  const agg = invariant(aggRow, "aggregate yields exactly one row");
  return {
    address: addrHex,
    episodes: rows.length, notionalUsd: agg.notional, feesUsd: agg.fees,
    medianDurationS: num(agg.median_dur),
    positions: rows.map((r) => ({
      id: r.id, pair: `${r.s0} / ${r.s1}`, feeLabel: `${r.fee / 10000}%`,
      openedTs: secs(r.opened_ts), closedTs: secs(r.closed_ts),
      durationS: r.duration_s, isOpen: r.closed_ts == null,
      notionalOpenUsd: num(r.notional_open_usd), feesUsd: num(r.fees_usd),
      klass: r.klass, score: num(r.score),
    })),
  };
});

/* ------------------------------------------------------------------- SSE */
/**
 * Server-Sent Events, not a WebSocket: Last-Event-ID makes resume-from-cursor a
 * protocol feature instead of something we hand-roll. Postgres LISTEN/NOTIFY is
 * deliberately not used as transport — it is not persisted, so a one-second
 * disconnect silently drops events.
 */
app.get("/v1/stream", async (req, reply) => {
  reply.raw.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",           // nginx must not buffer this route
    "access-control-allow-origin": "*",
  });

  /**
   * The cursor is (block_number, log_index), not a bare block number.
   *
   * A block-granularity cursor plus the 200-row page cap silently dropped the tail of any block
   * that produced more than 200 swaps: the next tick resumed at `block_number > N`, skipping
   * everything left in block N. `(block, log_index)` is the real grain of the swap table — it is
   * the primary key — so paging on it can't lose a row. Old clients sending a bare block number
   * still resume, just from that block's start.
   */
  const rawCursor = String(req.headers["last-event-id"] ?? "");
  const [curBlockRaw, curLogRaw] = rawCursor.split(":");
  let lastBlock = Number(curBlockRaw) || 0;
  /* log_index is int32 in Postgres; clamp anything a client sends us. */
  let lastLog = Math.min(Math.max(Number(curLogRaw) || 0, 0), 2_147_483_647);
  let lastEpisodeId = 0;
  let alive = true;

  /* A fresh connection starts after the newest swap already stored, so it streams only what
     arrives from now on. That bound has to be the real (block, log_index) pair: log_index is a
     Postgres `int`, so a MAX_SAFE_INTEGER sentinel overflows int32 and every tick throws — which
     is exactly how this stream went silent while still returning 200. */
  const { b, l } = invariant(
    (await q<MaxBlock>(
      `select coalesce(max(block_number),0)::bigint b,
              coalesce(max(log_index) filter (
                where block_number = (select max(block_number) from swap)),0)::int l
         from swap`))[0],
    "aggregate yields exactly one row");
  if (!lastBlock) { lastBlock = b; lastLog = l; }
  const { e } = invariant(
    (await q<MaxId>("select coalesce(max(id),0)::bigint e from lp_episode"))[0],
    "aggregate yields exactly one row");
  lastEpisodeId = e;

  const send = (event: string, data: unknown, id?: string | number) => {
    if (!alive) return;
    if (id != null) reply.raw.write(`id: ${id}\n`);
    reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const tick = async () => {
    if (!alive) return;
    try {
      const swaps = await q<SseSwapRow>(
        `select s.block_number, s.log_index, s.ts, s.pool, s.origin, s.amount0,
                s.amount_usd, s.tx_hash, t0.symbol s0, t1.symbol s1
           from swap s join pool p on p.address=s.pool
           join token t0 on t0.address=p.token0 join token t1 on t1.address=p.token1
          where (s.block_number, s.log_index) > ($1::bigint, $2::int)
          order by s.block_number, s.log_index limit 200`,
        [lastBlock, lastLog]);
      const tail = swaps[swaps.length - 1];
      if (tail) {
        lastBlock = tail.block_number;
        lastLog = tail.log_index;
        send("swaps", swaps.map((r) => ({
          ts: secs(r.ts), block: r.block_number, tx: hx(r.tx_hash), pool: hx(r.pool),
          pair: `${r.s0} / ${r.s1}`, trader: hx(r.origin),
          side: BigInt(r.amount0) > 0n ? "SELL" : "BUY", amountUsd: num(r.amount_usd),
        })), `${lastBlock}:${lastLog}`);
      }

      const eps = await q<SseEpisodeRow>(
        `select id, pool, owner, opened_ts, closed_ts, duration_s, klass,
                notional_open_usd, window_volume_usd, swap_count, spike_ratio, score
           from lp_episode
          where id > $1 or (closed_ts is not null and closed_ts > now() - interval '10 seconds')
          order by id limit 200`, [lastEpisodeId]);
      if (eps.length) {
        lastEpisodeId = Math.max(lastEpisodeId, ...eps.map((r) => r.id));
        send("positions", eps.map((r) => ({
          id: r.id, pool: hx(r.pool), owner: hx(r.owner),
          openedTs: secs(r.opened_ts), closedTs: secs(r.closed_ts),
          durationS: r.duration_s, isOpen: r.closed_ts == null, klass: r.klass,
          notionalOpenUsd: num(r.notional_open_usd), windowVolumeUsd: num(r.window_volume_usd),
          swapCount: r.swap_count, spikeRatio: num(r.spike_ratio), score: num(r.score),
        })));
      }

      const watermark = await getMeta<number>("watermark");
      send("head", { watermark, now: Math.floor(Date.now() / 1000) });
    } catch (e) {
      /* Keep the stream alive through a transient blip, but never silently: a schema error here
         would otherwise present as a stream that simply stops carrying data. */
      log.warn({ err: e }, "sse tick failed");
    }
  };

  /**
   * The close handler is registered BEFORE the first tick, and that ordering is the fix.
   *
   * 'close' is not sticky. Starting the timers, then awaiting a first tick that runs three
   * queries, left a window in which a client that went away (reload, proxy timeout) was never
   * observed: the handler was attached after the event had already fired, so the intervals ran
   * forever — three queries a second, per abandoned connection, writing into a dead socket.
   */
  const timer = setInterval(() => { void tick(); }, 1000);
  /* comment heartbeat: intermediaries kill idle connections */
  const hb = setInterval(() => { if (alive) reply.raw.write(": ping\n\n"); }, 15_000);
  const stop = () => { alive = false; clearInterval(timer); clearInterval(hb); };
  req.raw.on("close", stop);
  req.raw.on("error", stop);

  await tick();
  return reply;
});

app.listen({ port: PORT, host: "0.0.0.0" })
  .then(() => { log.info({ port: PORT, url: `http://localhost:${PORT}` }, "listening"); })
  .catch((e: unknown) => {
    /* Without this the bind failure surfaced as an unhandled rejection — a stack trace instead
       of the actionable line the boot preflight elsewhere is careful to print. */
    const detail = truncateError(e);
    log.error({ port: PORT, err: e }, "failed to bind");
    if (detail.includes('EADDRINUSE')) {
      console.error(`\n[api] port ${PORT} is already in use.\n  fix:  lsof -ti:${PORT} | xargs kill\n`);
    }
    process.exit(1);
  });

/* Ordered, idempotent shutdown: stop accepting, drain in-flight, then close the pool. */
let apiClosing = false;
async function closeApi(reason: string) {
  if (apiClosing) return;
  apiClosing = true;
  log.info({ reason }, "shutting down");
  const hard = setTimeout(() => process.exit(1), 15_000);
  hard.unref();
  try { await app.close(); } catch (e) { log.error({ err: e }, "error closing http"); }
  try { await pgPool.end(); } catch (e) { log.error({ err: e }, "error closing pg"); }
  clearTimeout(hard);
  process.exit(0);
}
process.on("SIGINT", () => { void closeApi("SIGINT"); });
process.on("SIGTERM", () => { void closeApi("SIGTERM"); });
process.on("unhandledRejection", (err) => {
  log.error({ err }, "unhandled rejection — treating as fatal");
  void closeApi("unhandledRejection");
});
