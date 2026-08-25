# CLAUDE.md — jit-swap

Working notes for this repo. Read this before changing anything.

**What it is:** a real-time indexer and console that catches wallets minting a concentrated-liquidity
position on **DragonSwap CL (Sei EVM, chain 1329)**, holding it through a burst of swap volume, and
burning it again. It draws each position as a bar on a chain-time axis: the bar starts at the mint,
keeps extending right while the position is open, and stops at the burn — with the swap count and
volume that happened inside that window written into it.

**The single most important design fact:** the *time gap* (a position must close within N minutes to
count) is a **read-side filter**, `WHERE duration_s <= G`. It never touches the write path. Changing
it in the UI is an index scan, not a re-index. Anything you build must preserve that.

---

## 1. Run it from a terminal

### 1.1 One-time setup (macOS)

```bash
brew install postgresql@16
brew services start postgresql@16
createdb jitswap

cd ~/Documents/nima/dragonswap/jit-swap
corepack enable            # provides pnpm
pnpm install
cp .env.example .env       # DATABASE_URL is commented out on purpose — see below
pnpm migrate
pnpm run doctor            # <- run this whenever anything looks wrong. `run` is required (§11.2)
```

`.env` ships with `DATABASE_URL` **commented out**, which makes it default to
`postgres://$USER@127.0.0.1:5432/jitswap`. A Homebrew Postgres has **no `postgres`
role** — the superuser is your macOS username — so a hardcoded `postgres` user is the
single most common reason this repo appears to do nothing on a fresh machine.

`pnpm migrate` prints:

```
  + 001_init.sql
  + 002_idempotency.sql
  + 003_window_precision.sql
timescaledb: not installed — plain postgres
migrations done
```

Both modes are supported; see §8. To pin the connection explicitly:

```bash
echo "DATABASE_URL=postgres://$(whoami)@127.0.0.1:5432/jitswap" >> .env
```

`pnpm run doctor` checks database, schema, every RPC endpoint (including whether it can
actually serve `eth_getLogs`, not just `eth_blockNumber`), and both ports — and prints
the exact fix for anything broken. **Run it first, always.**

### 1.2 Run everything

```bash
pnpm dev        # indexer + api + web, colour-tagged in one terminal
```

Or three terminals, which is what you want when debugging:

```bash
pnpm indexer    # ingests Sei mainnet
pnpm api        # http://localhost:8080
pnpm web        # http://localhost:5173
```

Open **http://localhost:5173**.

### 1.3 What a healthy indexer looks like

```
[registry] loaded 0 pools, 0 tokens
[engine] loaded 0 open positions
[indexer] rpc pool: https://evm-rpc-sei.stingray.plus, https://sei-evm-rpc.stakeme.pro, https://sei.drpc.org
[indexer] head=228281350 watermark=228280150 (1200 behind)
[indexer] no backfill by design — starting 1200 blocks back on a cold db
[registry] + USDC / WSEI 0.30%  0xcca2352200a63eb0aaba2d40ba69b1d32174f285
[registry] + USD₮0 / USDC 0.01%  0xf62bd525e82577a162de88bd70de032a62675237
[indexer] blk 228281385 (lag 0) · pools 6 · swaps 31 · lp 17 · episodes 4 open / 4 closed · SEI $0.0472
```

Read that status line as: **`lag 0`** means you are at the chain head — this is the number that
matters. `pools` grows on its own; there is no seed list. `SEI $0.047x` is derived from pool state,
so if it reads `$0.0000` your pricing graph has no anchor and every USD figure downstream is wrong.

A `[registry] rejected 0x… — CREATE2 mismatch` line is **correct behaviour**, not an error. See §7.1.

### 1.4 Verify it actually works

```bash
# 1. are we at the head?
curl -s localhost:8080/v1/health | jq '{watermark, head, lagBlocks, swaps, episodes, openPositions}'
```

Expect `lagBlocks` in the 0–5 range. Anything over ~200 and sustained means the indexer is losing.

```bash
# 2. is data landing?
psql jitswap -c "
select 'pools' t, count(*) n from pool where create2_ok
union all select 'swaps',    count(*) from swap
union all select 'lp_events',count(*) from lp_event
union all select 'episodes', count(*) from lp_episode
union all select 'closed',   count(*) from lp_episode where closed_ts is not null
union all select 'dupes',    count(*) from (select position_key,opened_block
                                              from lp_episode group by 1,2 having count(*)>1) x;"
```

`dupes` must be **0**. If it is not, §10 row 4.

```bash
# 3. is the pricing sane? three independent paths must agree
psql jitswap -tAc "
select t0.symbol||'/'||t1.symbol||' -> '||
       round((((sqrt_price_x96::numeric/pow(2::numeric,96))^2)
              * pow(10::numeric, t0.decimals-t1.decimals))::numeric, 6)
  from pool p join token t0 on t0.address=p.token0
              join token t1 on t1.address=p.token1
 where sqrt_price_x96 is not null;"
```

At time of writing this returns, and the three SEI-implied prices must agree to ~1%:

```
WBTC/USDC   -> 78971.03        # BTC in USD
WBTC/WSEI   -> 1679570.51      # 78971 / 1679570 = SEI $0.04702
USDC/WSEI   -> 21.209461       # 1 / 21.209   = SEI $0.04715
USD₮0/USDC  -> 0.999674        # a stable pair must sit on 1.0
WETH/USDC   -> 2473.28
```

If the stable pair is not ≈1.0, decimals handling is broken — check `token.decimals` first.

```bash
# 4. is the API serving?
curl -s localhost:8080/v1/pools | jq '.[0]'
NOW=$(date +%s); curl -s "localhost:8080/v1/positions?from=$((NOW-86400))&to=$NOW&max_duration_s=21600" | jq '.positions | length'
```

---

## 2. What the console should look like

Layout, left to right, top to bottom:

**Left rail — pools.** One row per pool: `WETH / USDC` with a `0.05%` pill, 24h volume, a 6h volume
sparkline, and a badge counting positions open in that pool *right now*. `All pools` at the top
aggregates. A filter box above. Clicking a row switches the **entire page** — title, price, chart,
positions, both ledgers. The selected row has a blue left bar.

**Header.** Big pool name, fee pill, contract address, live price (token0 in token1), live/follow
buttons.

**Filter bar.** Time-gap slider with presets (1 blk · 3 blk · 1m · 15m · 50m · 6h), min spike, min
notional, class chips, viewport presets, and a jump-to-time picker.

**KPI strip.** Positions in view · open right now · notional deployed · fees captured · max spike ·
median lifetime · top wallet · window volume · rollup tier.

**Chart, three stacked panes sharing one time axis:**

- *Price* — a line with a soft gradient fill, a halo dot at the live edge, a dashed rule to the axis
  and a price pill on it. No candles.
- *Volume* — bars. Grey is the quiet baseline; **ember means this bucket sits at or above the p80 of
  the non-empty buckets currently in view.** The tint is purely relative — it is recomputed per frame
  from the visible window and the min-spike control never reaches it. Roughly a fifth of non-empty
  buckets are ember by construction; that is the rule working, not a bug.
- *Positions* — the swimlane. One row per position, faint zebra banding.

**Swimlane marks — this is the part to check first when something looks wrong:**

| Mark | Meaning |
|---|---|
| Green cap, left edge of bar | mint |
| Red cap, right edge of bar | burn |
| Solid coloured bar | closed position; colour = class, opacity = score |
| Blue outlined bar + breathing dot | **open** — it extends right every frame as blocks are mined |
| Dashed vertical tick ahead of a live bar | the deadline it is racing (`mint + gap`) |
| Grey dashed bar | open, past the gap — muted, still drawing. **It never drops off**; it draws until the burn arrives |
| `◀` chevron at the plot edge | bar continues off-screen |
| Text inside the bar | `142 swaps · $412k` for closed, `12m open · $50k` for live |

`expired` (`app.ts` → `recompute`) is `isOpen && elapsed > gapS` and changes **styling only**. The gap
filter is `max_duration_s`, and `/v1/positions` applies it to the closed branch alone — open episodes
come back through `include_open` unfiltered, by design, because an open position has no duration yet.

**Blue vertical line near the right edge** is the live edge. **Everything right of it is greyed —
nothing exists there yet.** Left of `dataStartTs` is hatched with *"before the indexer started — no
backfill by design"*. On a fresh database that hatch covers almost the whole 24h view; that is
correct, not a bug. Use the **1h** preset until you have hours of data.

**Two ledgers at the bottom** — LP events and swaps, viewport-filtered, flashing on insert.

**Clicking a bar** opens the right drawer: mint/burn times and blocks, held-for vs gap, tick range,
notional in/out, fees (exact or estimated), fee capture share, dominance, re-mint ratio, window vs
in-range volume, spike ratio, swaps and counterparties, top counterparties, **the position's own
swaps**, transaction list, and a button through to the wallet page.

**Open positions show LIVE numbers.** `swap_count`, `window_volume_usd`, `dominance` and friends are
written to the episode row only at close, so an open position used to serve frozen NULLs — while the
counterparty block was always computed live, producing a drawer that read "SWAPS 0" beside a
counterparty with 29 swaps. `/v1/positions/:id` now computes the window metrics live when
`closed_ts is null` (flagged `metricsLive: true`), which is what the panel's "running totals" banner
already claimed. Peak liquidity for a live dominance comes from `position.peak_liquidity`, since
`lp_episode.liquidity_peak` is only stamped at close.

**The "Swaps in window" list** is every swap inside the position's `(block, log_index)` range, newest
first, capped at 300. `inRange` marks the ones whose tick path actually crossed the position's
range — the only ones it could earn on; the rest are dimmed. This is the same window the engine
counts, so the list length matches the `Swaps` metric above it.

**Deep zoom.** The trigger is `blockPx >= 6` in `drawTimeAxis` — pixels per block, so it is
*width-dependent*, not a fixed span (≈79s at a 900px plot, ≈130s at 1500px). Below it the axis draws
one tick per block and prints `1 tick = 1 block`, and the rollup tier drops to `1s` — so the volume
pane shows one bar per **second**, which at Sei's rate is roughly two blocks, not one bar per swap.

---

## 3. Code map

```
db/migrations/         plain SQL, applied in filename order by `pnpm migrate`
packages/shared/src/
  config.ts            THE env reader — Zod-validated, `Secret`, START_BLOCK. Nothing else
                       may touch process.env
  errors.ts            HttpishError, the failure taxonomy, scrubUrls/truncateError
  invariant.ts         invariant / assert / assertNever / unhandled
  logger.ts            the structured-logging seam (the only sanctioned console call)
  chain.ts             addresses, ABIs, event topic0s, CREATE2, viem client
  rpc.ts               sticky health-gated JSON-RPC pool   <- read §7.2 before touching
  db.ts                pg pool, bytea<->hex, tx(), meta kv
  migrate.ts           migration runner
packages/indexer/src/
  main.ts              the block loop, watermark, reorg assert, remint sweep
  registry.ts          pool + token discovery and CREATE2 admission
  pricing.ts           pool-derived USD pricing               <- read §7.3
  engine.ts            decode, owner resolution, position state machine, episodes, rollups
packages/api/src/
  main.ts              Fastify REST + SSE
apps/web/
  index.html           markup + all CSS (single file, matches the approved design)
  src/app.ts           data layer + canvas renderer + interactions
```

**Where to make a change:**

| You want to… | Touch |
|---|---|
| add an event | `chain.ts` (abi + topic + `WATCHED_TOPIC0`) then `engine.ts` |
| change classification | `engine.ts` → `closeEpisode`, and mirror the labels in `app.ts` `CLASSES` |
| add a metric to the drawer | `engine.ts` (compute + column) → migration → `api/main.ts` → `app.ts` |
| add a filter | `api/main.ts` `/v1/positions` → `app.ts` `fetchAll()` query string + a control |
| change chart marks | `app.ts` `drawLanes` / `drawVol` / `drawPrice` only |
| restyle | `apps/web/index.html` `<style>` — never inline styles in `app.ts` |

**How the console reaches the API: it doesn't, directly.** `app.ts` opens with `const API = ""` and
every call — `fetch`, and the `EventSource` on `/v1/stream` — is a **same-origin relative path**. There
is no base URL, no `VITE_API_URL`, no CORS preflight in the browser. In development the Vite dev
server proxies `/v1` to `http://localhost:${API_PORT ?? 8080}` (`apps/web/vite.config.ts`), and that
proxy is the entire wiring.

Two consequences worth internalising before you touch either file:

- **A production build is not self-contained.** `vite build` emits `dist/web`, which will request
  `/v1/*` from whatever origin serves it. Serving it as static files without a reverse proxy for
  `/v1` gives you the exact "everything is `—`" symptom in §10. The API's `@fastify/cors` with
  `origin: true` exists for direct cross-origin use, but the console never relies on it.
- **Do not "helpfully" add an absolute API URL to `app.ts`.** The relative path is what keeps the SSE
  stream on the same origin, and same-origin is what lets HTTP/2 multiplex it alongside the REST
  calls instead of burning one of the browser's six HTTP/1.1 connections (§6).

---

## 4. Data model

| Table | Grain | Notes |
|---|---|---|
| `token` | address | `is_reference` = pricing whitelist |
| `pool` | address | `create2_ok` must be true; live `sqrt_price_x96` / `tick` / `liquidity` |
| `block` | number | only blocks that produced logs (~7% of them) |
| `swap` | `(block_number, log_index)` | `tick_before` + `tick_after` are what make in-range attribution possible |
| `lp_event` | `(block_number, log_index)` | `owner` resolved, `raw_owner` as emitted — keep both |
| `position` | `position_key` | live state only; rows are deleted when liquidity hits zero |
| `lp_episode` | id | **the product.** one row per mint→burn |
| `bucket_60`, `bucket_3600` | `(pool, bucket)` | rollups, maintained incrementally by the indexer. `volume_usd` / `fees_usd` / `swaps` accumulate with `+`; **`traders` uses `greatest(old, new)`**, so it is a lower bound whenever a bucket is written across more than one batch. Never present it as an exact distinct count |
| `meta` | key | `watermark`, `last_hash` |

`position_key` is the NFT `tokenId` zero-padded to 32 bytes when the position is an NPM position,
otherwise `keccak(pool, rawOwner, tickLower, tickUpper)` for wallets that hit the pool directly —
which is the JIT case, since searchers skip the NPM to save gas.

**Invariants. Do not break these:**

1. `lp_episode` is unique on **`(position_key, opened_block, opened_log_index)`** — the idempotency
   backstop (§7.6). The log index is not decoration: without it, two genuine mint→burn cycles of the
   same position inside one block collapsed into a single row (the second mint hit `on conflict do
   nothing`, the fallback select handed back the already-closed first episode, and the second burn
   overwrote it) — precisely the same-block churn this tool exists to measure. A *replayed* mint has
   the same log index and still resolves to the same episode, so replay protection is unchanged.
2. `lp_episode` also has `ep_poskey_live_idx`, unique on `(position_key) where closed_ts is null`:
   **at most one open episode per position key at a time.** A bug that opens a second episode before
   closing the first fails the insert rather than corrupting the swimlane. Both indexes matter; the
   first stops replays, the second stops overlapping lifecycles.
3. Every `swap.pool` and `lp_event.pool` exists in `pool` with `create2_ok = true`.
4. `duration_s` is set only on close and is never derived from the gap setting.
5. Money is `numeric`, never float. `pg.types` maps numeric → string in `db.ts`; keep it that way.
6. Addresses are `bytea` (20 bytes), not text.

---

## 5. The episode model

An episode is one position holding non-zero liquidity, from the mint that lifts it off zero to the
burn that returns it to zero **or under `DUST_FRACTION` (1%) of its peak**. Full exits routinely
leave a wei behind; treating that as still-open silently suppresses real episodes.

Computed at close (`engine.ts` → `closeEpisode`):

| Field | Meaning |
|---|---|
| `window_volume_usd` | all pool volume between mint and burn |
| `in_range_volume_usd` | volume whose tick path crossed this position's range — the only volume it could earn on. The test is `least(tick_before,tick_after) <= tick_upper and greatest(...) >= tick_lower` |
| **the window itself** | a `(block_number, log_index)` range strictly between the mint and the burn, NOT a timestamp range. Every log in a block shares one timestamp, so bounding by `ts` made an atomic JIT count every other swap in its block. `opened_log_index` / `closed_log_index` (migration 003) are what make this exact |
| `spike_ratio` | window volume ÷ trailing baseline **rate**. `NULL` until the pool has ≥1h of history, **and `NULL` when `duration_s` is 0** — there is no meaningful "expected volume in zero seconds", and the old `1e-6` floor turned every atomic JIT into `window_volume × 1e6` |
| `fees_usd` | exact when Collect and Burn share a transaction (`Collect − Burn`), pro-rata estimate otherwise. `fees_exact` says which — never quote an estimate as ground truth. The estimate is `in_range_volume_usd × fee/1e6 × fee_capture_share` |
| `dominance` | **peak** position liquidity ÷ pool liquidity **as of the close**, snapshotted when the burn is seen. `NULL` when the pool's liquidity is 0 (uninitialised, or a failed `slot0` read) — the old fallback divisor of 1 made dominance the raw uint128 peak (~1e18), which overflowed the column and stalled the indexer on a retry loop |
| `fee_capture_share` | `dominance / (1 + dominance)` — the position's share of the pool once its own liquidity is counted |
| `fee_per_capital_sec` | `fees_usd / (notional_open_usd × duration_s)`, both floored at 1. Yield density, so a 2-second position is comparable to a 6-hour one |
| `width_ratio` | `(tick_upper − tick_lower) / tick_spacing` — range width in tick spacings. Written twice: at open and again at close |
| `score` | 0–9.9 heuristic combining dominance, share, fee density, spike, and a width penalty. **Drives bar opacity in the swimlane** (`app.ts` → `drawLanes`, `0.60 + score/9 × 0.40`). Presentational only — no filter or class depends on it |
| `remint_ratio` | notional the same owner put back into the same pool within `REMINT_WINDOW_S` |

**All of the window metrics are `tracked`-only.** The `closeEpisode` window query ends `and tracked`,
so `window_volume_usd`, `in_range_volume_usd`, `swap_count` and `distinct_counterparties` count
*priced* swaps exclusively — the ones where `swapUsd` found a whitelisted side. A swap in a pool with
no reference-token leg is invisible to every one of them. This is the first thing to check when a
position looks misclassified.

### Classification

Evaluated in this order:

| Class | Rule |
|---|---|
| `NO_CAPTURE` | `swap_count = 0` — **checked first**, whatever the duration |
| `ATOMIC_JIT` | `opened_block == closed_block` — one block, one bundle |
| `FAST_JIT` | `1 < duration_s <= 2` **and** dominance ≥ 2 **and** fees > 0 |
| `SHORT_LIVED` | `1 < duration_s <= 2` that failed the FAST_JIT test, **or** `<= 60s` |
| `EPISODIC` | ≤ 6h (21600s) |
| `PASSIVE` | longer |
| `REBALANCE` | `remint_ratio ≥ 0.7`, applied by the sweep — overrides everything above |

**`ATOMIC_JIT` is a same-block test.** It compares `opened_block` to `closed_block` directly. It used
to be `duration_s <= 1`, which at ~526ms blocks also swallowed mint-in-N / burn-in-N+1 — two blocks,
which no single bundle can span.

The ≤2s band is a single branch: it resolves to `FAST_JIT` when dominance and fees clear the bar and
falls straight to `SHORT_LIVED` when they do not — it does not fall through to the ≤60s test.

`NO_CAPTURE` exists because same-block vault churn was being labelled `ATOMIC_JIT`. **A position no
swap ever crossed captured nothing and is not JIT, whatever its duration says.** On a fresh run it
is typically the majority class — that is the point. Remember `swap_count` is tracked-only: an
unpriced pool produces `NO_CAPTURE` for everything in it.

`REBALANCE` is the ALM discriminator. Steer-style vaults rebalance constantly and are entirely
legitimate; without this they drown the signal. **JIT ends with capital leaving the pool; a
rebalance ends with it re-entering in a different range.** Classify, never discard.

---

## 6. API

| Endpoint | Purpose |
|---|---|
| `GET /v1/health` | watermark, head, lag, `dataStartTs`, per-node RPC health |
| `GET /v1/pools` | registry + 24h volume + live position count |
| `GET /v1/series?from&to&step&pool` | chart buckets |
| `GET /v1/positions?from&to&max_duration_s&min_spike&min_notional&class&pool&owner&include_open` | the swimlane |
| `GET /v1/positions/:id` | full breakdown + counterparties + **the position's swaps** + transactions. Metrics are read off the row for a closed episode and computed live for an open one (`metricsLive`) |
| `GET /v1/swaps`, `GET /v1/lp-events` | raw ledgers |
| `GET /v1/wallets/:addr` | wallet profile |
| `GET /v1/stream` | SSE: `head`, `swaps`, `positions` |

**`/v1/positions` uses overlap semantics, not containment** —
`coalesce(closed_ts, now()) >= from AND opened_ts <= to` — so a bar straddling the viewport edge still
renders as a clipped bar, and an open episode overlaps by virtue of not having ended. Do not "fix"
this to containment, and do not drop the `coalesce` — without it every live bar disappears.

The rest of `/v1/positions` is fussier than it looks, and the fussiness is deliberate:

- `max_duration_s`, `min_spike` and `class` are applied to the **closed branch only**. Open episodes
  arrive through the `include_open` branch with just the overlap, notional and `pre_history`
  conditions. An open position has no `duration_s` or `klass` yet, so filtering it on either would
  make live bars flicker out of the swimlane the moment they were drawn.
- `min_spike` passes rows where `spike_ratio is null`. That is the same honesty rule as §5 — a pool
  under an hour old has no baseline, and silently hiding those episodes would misreport a young
  database as quiet.
- `not e.pre_history` is unconditional on both branches (§12).
- `include_open` defaults to **on**; it is off only for a literal `include_open=0`.
- `limit` defaults to **800** and is capped at 2000. The cap is silent — a busy window truncates with
  no marker in the response, which is the pagination gap in §12.

**`/v1/series` must return dense buckets, including empty ones.** The web axis would otherwise
compress quiet periods and the time axis would lie. `densify()` in `app.ts` backfills gaps; if you
move that server-side, keep the guarantee.

**SSE, not WebSocket**, because `Last-Event-ID` makes resume-from-cursor a protocol feature. Postgres
`LISTEN/NOTIFY` is deliberately **not** the transport — it is not persisted, so a one-second
disconnect drops events silently. In production serve `/v1/stream` over **HTTP/2** (HTTP/1.1 caps
~6 connections per origin, so three tabs hang) and disable proxy buffering on that route.

**The SSE cursor is a block number, not a row id.** `Last-Event-ID` carries the last block seen and
the query resumes at `where s.block_number > $1`, capped at 200 swaps per tick. Because the cursor
advances by a whole block, a block that produces more than 200 swaps loses its tail on the next tick
rather than paging through it. `(block_number, log_index)` is the real grain and would be the fix.
The `positions` event is separate: it resends anything with `id >` the cursor *or* closed in the last
10 seconds, so the client sees a bar flip from open to closed without a refetch.

---

## 7. Chain gotchas — the expensive ones

### 7.1 The real Uniswap V3 is also deployed on Sei

Factory `0x75FC…c9b3`. Its pools are **99.6% byte-identical** to DragonSwap's and emit **identical
event topics**. Filtering logs by topic alone silently indexes a rival DEX into your tables and you
will never notice.

Every pool must be admitted by CREATE2 against DragonSwap's own init code hash:

```
FACTORY            0x179D9a5592Bc77050796F7be28058c51cA575df4
POOL_INIT_CODE_HASH 0x7eeacb23bdc28add5b4c2a0b30a03d6280208d04ba9baf8f56e87a331cf73590   # NOT Uniswap's
```

`registry.ts` → `admit()` does this and caches rejections. Never add a pool any other way.

### 7.2 RPC

- **Head and `eth_getLogs` for a range must come from the same node.** Sei's public endpoints drift
  tens of blocks apart; viem's `fallback` transport happily mixes them and you get `Unknown block`
  forever. That is why `rpc.ts` exists and is sticky. **Do not replace it with viem's fallback.**
- **There are two RPC paths, and the ban applies to one of them.** `RpcPool` (`rpc.ts`) is sticky and
  health-gated, and serves the *ordered* calls: `eth_blockNumber`, `eth_getLogs`, and the batched
  `eth_getBlockByNumber`. `makeClient()` (`chain.ts`) *does* use viem's `fallback` — deliberately, and
  it is not a bug. It is only ever used for **point-in-time contract reads** (`registry.ts`
  `token0`/`fee`/`slot0`, `engine.ts` `ownerOf`), which are indifferent to which node answers because
  no watermark depends on them. Keep that split: anything that advances the watermark goes through
  `RpcPool`, anything that just asks the chain a question can use the viem client.
- `eth_getLogs` is capped at **2000 blocks** by the node. `LOG_RANGE=1900`. Raising it fails.
- `evm-rpc.sei-apis.com` — the *official* endpoint — answers `eth_blockNumber` perfectly and fails
  `eth_getLogs` essentially always. It is a fallback here, never the primary.
- `eth_subscribe("logs")` over WS returns a valid subscription id and then emits **nothing**. Never
  use it as a source of truth. HTTP `eth_getLogs` is authoritative.
- Block time is **~526ms measured**, not the documented 400ms. `BLOCK_MS` in `chain.ts`.
- ~93% of blocks are empty, so headers are only fetched for blocks that produced logs.
- **For anything beyond a demo, buy an archive-capable endpoint.** Verify with a real 1900-block
  `eth_getLogs`, not just a head query.

### 7.3 Pricing

`findEthPerToken` is commonly described as recursive. **It is not — it is a single-hop max-depth
scan, and that is deliberate.** The depth comes from an inductive invariant (a whitelisted token's
pools only have whitelisted counterparties); turning it into a real BFS breaks the anti-circularity
property that stops a manipulated pool poisoning the whole graph. Keep it single hop.

Swap volume takes the **whitelisted side** of the swap, never an average of both.

### 7.4 Ownership

- Pool `Mint`/`Burn`/`Collect` carry `owner = the PositionManager` for NFT positions, not the person.
  Join to the NPM `IncreaseLiquidity`/`DecreaseLiquidity` **in the same transaction** to recover the
  `tokenId`, then resolve the owner.
- **The position NFT is burned in the same transaction as the final Burn.** A naive `Transfer → 0x0`
  handler overwrites the owner with the zero address and the exit is attributed to nobody. `engine.ts`
  ignores transfers to `0x0` and falls back to the last known owner.
- Staked positions show `ownerOf == the V2 Staker`; follow `DepositTransferred` back to the depositor.
- The NPM `Collect` and the pool `Collect` share a name and have **different topic0s**. Always key on
  emitting address + topic0, never on name.

### 7.5 Naming

DragonSwap's own contracts call the concentrated-liquidity deployment **"V2"**, while their API,
DefiLlama and GeckoTerminal call it **"V3"**. This repo says **CL** everywhere. Keep it that way.

### 7.6 Idempotency

A batch that fails halfway is retried from the same watermark. `swap` and `lp_event` inserts are
`on conflict do nothing`, but the **position/episode state machine is not naturally idempotent** — a
retry would create a second episode for the same position. `processBatch` therefore drops any log
already present in `lp_event`, and `(position_key, opened_block)` is unique as a backstop.

**If you add state that advances per log, it must survive a replay of that log.**

Three mechanisms carry that guarantee, and all three are load-bearing:

1. **Rollups are derived from what the INSERT accepted, not from the decoded batch.** `flushSwaps`
   uses `on conflict do nothing … returning` and rebuilds the minute buckets from the returned rows.
   The bucket upserts are additive (`volume_usd + excluded.volume_usd`), so computing them from the
   decode loop double-counted on every replay — permanently inflating the chart, the 24h rail and
   every spike baseline, with nothing to indicate it had happened.
2. **In-memory state is rebuilt after a rollback.** `processBatch` mutates the engine's `positions`
   Map and the registry's pool/token Maps, and those mutations are *not* inside the batch
   transaction. On failure `main.ts` calls `engine.reload()` and `reg.reload()` before retrying —
   otherwise the retry sees a position whose Mint had "already been applied" in memory, decides it
   is not opening, and never creates the episode at all. The registry caches only *after* its insert
   is staged, for the same reason.
3. **The episode unique index includes the log index** — see invariant 1 in §4.

### 7.7 `Transfer` has the same topic0 for ERC-721 and ERC-20

`Transfer(address,address,uint256)` is byte-identical between the two standards, so `WATCHED_TOPIC0`
containing it means `eth_getLogs` (which is called with no address filter) returns **every token
transfer on Sei** — measured at roughly 5× the Swap volume. `main.ts` drops any `Transfer` not
emitted by the NPM or the staker before deriving `blockNums`.

That filter is not an optimisation. Without it, a block whose only event was an unrelated ERC-20
transfer still got a full `eth_getBlockByNumber(.., true)` body fetched: 298 blocks of real pool
activity produced 370 header fetches, breaking the documented ~7%-of-blocks property in §7.2.

---

## 8. TimescaleDB is optional

The schema runs on plain Postgres. `001_init.sql` ends with a guarded block: if the `timescaledb`
extension is available it is enabled and `swap` / `lp_event` become hypertables. Nothing else
changes — rollups are maintained incrementally by the indexer either way. `pnpm migrate` prints which
mode you are in.

**The Timescale path is written but not exercised** — it has only ever been run on plain Postgres.
Treat it as untested until you have.

---

## 9. Configuration

| Var | Default | Read by | Notes |
|---|---|---|---|
| `DATABASE_URL` | `postgres://$PGUSER‖$USER‖$LOGNAME@127.0.0.1:5432/jitswap` | all | the literal `postgres` role is only the last fallback when the environment names no user at all. §1.1 |
| `RPC_PRIMARY` | `https://evm-rpc-sei.stingray.plus` | indexer, api, doctor | the only public endpoint that reliably served `eth_getLogs` during the build |
| `RPC_FALLBACK`, `RPC_FALLBACK_2` | stakeme, drpc | indexer, api, doctor | flaky; the pool health-gates them |
| `START_BLOCK` | *(unset)* | indexer | absolute block to begin at on a cold db; overrides `START_BEHIND_HEAD`. §9.1 |
| `START_BLOCK_FORCE` | `false` | indexer | also rewind an existing watermark to `START_BLOCK`. §9.1 |
| `START_BEHIND_HEAD` | `1200` | indexer | blocks back on a cold db (~10 min) |
| `LOG_RANGE` | `1900` | indexer | node ceiling is 2000; do not raise |
| `POLL_MS` | `400` | indexer | head poll when caught up |
| `DUST_FRACTION` | `0.01` | indexer | liquidity ≤ peak × this is a full exit. **Changing it is a rebuild** — which is exactly why it is not a UI control |
| `REMINT_WINDOW_S` | `900` | indexer | look-forward for the rebalance discriminator |
| `API_PORT` | `8080` | api, doctor — **not vite** | see below |
| `WEB_PORT` | `5173` | doctor — **not vite** | see below |
| `LOG_LEVEL` | `info` | all | `debug` \| `info` \| `warn` \| `error` |
| ~~`MIN_TRACKED_USD`~~ | `1` | **nothing** | dead. It is in `.env.example` and `.env` and no code reads it. Wire it or delete it; do not reason about it |

### 9.1 Choosing where to start — `START_BLOCK`

By default a cold database starts `START_BEHIND_HEAD` (1200) blocks back and there is no backfill.
`START_BLOCK` overrides that with an absolute block number.

```bash
START_BLOCK=228297555 pnpm indexer          # cold db: begin exactly here
START_BLOCK=228297555 START_BLOCK_FORCE=true pnpm indexer   # also rewind an existing watermark
```

Precedence is `START_BLOCK` → a stored watermark → `START_BEHIND_HEAD`. Four behaviours, all of them
deliberate:

| Situation | What happens |
|---|---|
| Cold database | starts at `START_BLOCK` |
| `START_BLOCK` > chain head | **refuses to start**, logs the block and the head |
| Watermark exists, no force | **stands down** — keeps the watermark and logs that `START_BLOCK` was ignored, with the flag to set. The watermark is the one piece of state that must never be silently moved |
| `START_BLOCK_FORCE=true` | rewinds the watermark, after a boot probe |

**The boot probe is the point.** Before rewinding, the indexer asks the endpoint for logs at
`START_BLOCK` and exits with the reason if that fails, rather than entering a retry loop on
`unknown block`. Most public Sei nodes prune, so anything more than a few thousand blocks back needs
an archive endpoint (§7.2) — and you find that out in one line at boot instead of from a scrolling
error.

**Rewinding is safe.** Swap inserts are `on conflict do nothing`, the rollups are derived from what
the insert *actually accepted* (so replayed volume is not double-counted), and the LP replay guard
drops events already in `lp_event`. A re-index of already-seen blocks reports `swaps 0 · lp 0` and
changes nothing — which is itself the check that idempotency still holds.

### 9.2 How `.env` actually reaches the processes

**`config.ts` is the only module that reads `process.env`.** It loads dotenv, validates the whole
environment against a Zod schema, and exits at boot with the offending field names if anything is
wrong — `LOG_RANGE=abc` is an immediate legible failure instead of a `NaN` block range that quietly
asks the node for nothing. `env()` memoises and freezes the result.

This replaced a set of module-scope `process.env` reads scattered across `indexer/main.ts`,
`engine.ts` and `api/main.ts` that only worked by accident of import order — dotenv was a side effect
of importing `db.ts`, so anything that read env at module scope depended on `db.ts` being upstream in
its import graph.

**Do not add a `process.env` read anywhere else.** Add the field to `EnvSchema` and take it from
`env()`. Secrets go through the `Secret` class in the same file: `#value` is a true private field, so
`JSON.stringify`, `util.inspect`, string coercion and spreading all yield `[redacted]` — the logger's
redaction is a backstop, not the control.

**`vite.config.ts` never loads `.env`.** Vite does not populate `process.env` from a `.env` file for
its own config, and nothing calls `loadEnv` there. So `API_PORT` / `WEB_PORT` set in `.env` are
honoured by `api` and `doctor` and **silently ignored by the web dev server**: move the API to 8081 in
`.env` and the Vite proxy keeps pointing at 8080, every `/v1/*` call 502s, and the console renders the
"API is down" state described in §10 while the API is in fact perfectly healthy. Export them in the
shell if you need to move a port:

```bash
API_PORT=8081 WEB_PORT=5174 pnpm dev
```

---

### 9.3 Errors, logging, and what may reach a client

Three rules, and one seam each.

**Every error string goes through `truncateError`** (`shared/src/errors.ts`). viem embeds the full
RPC URL in its messages, and a paid endpoint carries its API key in the URL path — one unscrubbed
`console.error(err)` publishes the provider credential to whatever is scraping stdout.
`scrubUrls` reduces any URL to its origin: enough to say which endpoint failed, nothing more.

**Errors are classified, never string-matched at the call site.** `classify()` maps a thrown value
onto a closed taxonomy (`RPC_TIMEOUT`, `RPC_UNKNOWN_BLOCK`, `DB_SERIALIZATION`, …) with a
`transient` flag. Rule order is load-bearing: `Unknown block` is tested before the generic timeout
rule because it means head and logs came from different nodes (§7.2) and is fixed by retrying on the
sticky node, not by backing off. Unknown failures are classified transient — an indexer that stops
on an unrecognised error is worse than one that retries it, because the watermark is what we cannot
lose.

**The API has exactly one terminal error handler** (`app.setErrorHandler`). ZodError → 400 with
field paths; `HttpishError` → its status and code; a Fastify 4xx → passed through with its code but
never its message; everything else → 500 `{"error":"INTERNAL"}` with the real detail logged only.
`HttpishDetails` is typed to scalars, so a `{ rpcUrl }` or a raw viem error physically cannot be
echoed to a browser. That single funnel is what makes "no stack trace, no RPC URL, no SQL ever
reaches a client" checkable in one place.

**Nothing calls `console.*` outside the logger** — `no-console` is an ESLint error with a short
allowlist for the boot paths that must print an actionable fix before a logger exists. Bare
`catch {}` is gone: the only remaining swallows are genuinely best-effort side channels
(`persistPoolState`, the remint sweep, an SSE tick) and every one of them logs at the catch. That
rule paid for itself during this work — a silent `catch {}` in the SSE tick was hiding an int32
overflow that made the stream return 200 and then emit nothing.

---

## 10. Troubleshooting

**Run `pnpm run doctor` first.** It checks every prerequisite and prints the fix.

| Symptom | Cause | Fix |
|---|---|---|
| **`pnpm doctor` prints nothing and exits 0** | you typed it without `run`, so pnpm ran **its own** built-in doctor and never touched this project | `pnpm run doctor`. §11.2 |
| **Console loads but everything is `—`, rail empty, `reconnecting…`** | **the API is not running** — every `/v1/*` is `ECONNREFUSED`. `concurrently` keeps web alive when api dies, so `pnpm dev` looks fine | run `pnpm api` alone and read the error; `pnpm run doctor` |
| Same symptom, but `curl localhost:8080/v1/health` is fine | you moved `API_PORT` in `.env`; Vite never reads `.env`, so its `/v1` proxy is still on 8080 | export the port instead: `API_PORT=8081 pnpm dev`. §9.1 |
| `role "postgres" does not exist` | `.env` pins a role Homebrew never created | `echo "DATABASE_URL=postgres://$(whoami)@127.0.0.1:5432/jitswap" >> .env` |
| `getLogs … Unknown block` on a loop | head and logs came from different nodes | you replaced `rpc.ts` with a non-sticky transport. §7.2 |
| `server too busy` / `no backend is currently healthy` | public endpoint under load | expected; the pool ejects it for 60s. Buy a paid endpoint |
| `lag` climbing without errors | slow node, or a slow query in `closeEpisode` | check `pg_stat_activity`; the window-metrics query is the usual suspect |
| Duplicate episodes for one position | idempotency broken | §7.6. `dupes` query in §1.4 must be 0 |
| Owner is `0x0000…0000` | NFT-burn Transfer overwrote the owner | §7.4 |
| Everything classed `ATOMIC_JIT` | `NO_CAPTURE` check removed or moved after the duration checks | §5 — it must be first |
| **Everything classed `NO_CAPTURE` with $0 volume, especially same-block positions** | `closeEpisode` is reading the `swap` table before this batch's swaps were flushed | the closes must stay DEFERRED until after `flushSwaps` — see `pendingCloses` in `engine.ts`. This was the single worst bug in the repo: every atomic JIT recorded "captured nothing" |
| Chart / 24h volume drifting upward with no new trades | rollups computed from the decoded batch instead of from what the INSERT accepted | §7.6 mechanism 1 |
| An episode's window volume looks too high for a same-block position | window bounded by timestamp instead of `(block, log_index)` | §5 — every log in a block shares one `ts` |
| Spike ratios of 40×+ on a young db | baseline divided by a fixed 24h instead of actual coverage | `closeEpisode` computes a *rate* over `span_s` and returns null under 1h |
| Whole 24h chart is hatched | database is younger than the viewport | correct. Use the 1h preset |
| Volume pane is a wall of ember | tint made absolute instead of percentile | `drawVol` gates on `volume >= p80` of the visible non-empty buckets, nothing else |
| UI shows data right of the live edge | a bucket past `S.now` was rendered | nothing may exist right of `now`; the `b.t >= S.now` guards in `app.ts` |
| `SEI $0.0000` in the status line | no stable↔WSEI pool discovered yet | wait for one to trade, or check `is_reference` on the tokens |
| Rows silently missing from the swimlane | lane height computed as pitch without subtracting the gap | `laneMetrics()` derives `laneH` from `pitch - gap` |
| Port 8080 already bound after a restart | the pid file tracks the `pnpm` wrapper, not node | `fuser -k 8080/tcp` (or `lsof -ti:8080 \| xargs kill` on macOS) |

**Do not** `pkill -f "tsx packages/indexer"` — the pattern matches your own shell's command line and
kills the session. Kill by port or by pid file.

---

## 11. Conventions

- TypeScript, ESM, run through `tsx` — there is no build step for the server packages.
- No ORM. Plain SQL in the file that owns the table.
- Migrations are append-only: add `003_*.sql`, never edit an applied file.
- Comments explain **why**, especially where the code looks wrong but is deliberate (single-hop
  pricing, sticky RPC, overlap semantics, dense buckets). Do not "tidy" those away.
- The web app is dependency-free at runtime — a hand-rolled canvas renderer, no chart library. If
  you swap in TradingView Lightweight Charts, note its X axis is a **logical bar-index axis**, which
  is why the API must emit dense buckets.
- Never put money in a float. Never put an address in a text column.

### 11.1 Verifying a change

**There is no test suite.** No `pnpm test`, no vitest/jest — do not go looking for one. There ARE two
automated gates, and both currently pass clean:

```bash
pnpm check      # tsc --noEmit — strict + noUncheckedIndexedAccess + exactOptionalPropertyTypes
                # + noImplicitOverride + noFallthroughCasesInSwitch + verbatimModuleSyntax
                # + erasableSyntaxOnly
pnpm lint       # eslint 10 flat config, typescript-eslint strictTypeChecked + stylisticTypeChecked
```

`pnpm lint` is type-aware, which is what makes it worth running: `no-floating-promises` is the rule
that matters here — an unawaited `setMeta` or `persistPoolState` is a silently dropped side effect in
a service whose whole premise is that the watermark never lies. `no-explicit-any` is on, and the
codebase is clean of it: raw SQL rows name their shape next to the query (`q<RowType>`, no default
type parameter), and viem's decoded-event union is narrowed in exactly one place (`argsOf` in
`engine.ts`).

Neither gate catches anything about SQL semantics, decimals, classification, or the canvas. Everything else is verified by running the thing and reading §1.4: the three pricing paths
must agree to ~1%, the stable pair must sit on 1.0, `dupes` must be 0, and `lagBlocks` must be in the
0–5 range. A change to `closeEpisode` or `pricing.ts` is not done until those four still hold.

**This directory is not a git repository** — there is no `.git`, so there is no history to consult, no
blame, and nothing to revert to. The "migrations are append-only" rule above is therefore a convention
with nothing enforcing it: editing an applied `.sql` file leaves a database that no longer matches its
own schema and no record that it ever did. Back up before destructive work (`pg_dump jitswap > …`),
and if you are about to do anything substantial, `git init` first.

### 11.2 Bare `pnpm doctor` does not run this repo's doctor

**`doctor` is a built-in pnpm command** ("Checks for known common issues"), and a built-in wins over a
`package.json` script of the same name. So bare `pnpm doctor` runs *pnpm's* doctor, prints nothing on
a healthy toolchain, and **exits 0 without ever touching this project** — no database check, no RPC
check, no port check. It looks exactly like a clean bill of health. It is not one. This is why every
invocation in this file says `pnpm run doctor`; the `run` is load-bearing.

```bash
pnpm run doctor                          # the repo's doctor. `run` is not optional here
npx tsx packages/shared/src/doctor.ts    # same thing, one less layer
```

`pnpm migrate`, `pnpm indexer`, `pnpm api`, `pnpm web`, `pnpm dev` and `pnpm check` are not shadowed
and work bare. Only `doctor` collides. If you add a script, check it against `pnpm --help` first —
`init`, `add`, `remove`, `list`, `why`, `link`, `pack`, `publish`, `server`, `start` and `test` are
all built-ins too, and `start`/`test` in particular fall through to a script only by accident of
pnpm's compatibility rules.

---

## 12. Known gaps

- **No warm start.** Positions already open when the indexer starts are unknown, so their eventual
  burn produces no episode. `position.pre_history` exists for this; the boot-time sweep
  (`NPM.totalSupply` → `tokenByIndex` → `positions()` through Multicall3, ~49k tokenIds) is not
  implemented. **Do this before trusting long-run numbers.**
- **Multi-position transactions.** When one tx touches several NFT positions, pool events are matched
  to NPM events on exact amounts. Identical amounts in one tx are ambiguous — rare, unhandled.
- **No pagination.** `/v1/positions` caps at 2000 rows (default 800) and truncates silently; keyset
  cursors are designed for, not built. The SSE swap stream *is* properly paged — its cursor is
  `(block_number, log_index)`, the real grain of the table, so a block with more than 200 swaps no
  longer loses its tail.
- **`remint_ratio` is null until the sweep runs** (every 30s, only for episodes older than
  `REMINT_WINDOW_S`). The drawer shows "pending" — that is honest, not a bug.
- **Counterparty attribution uses `tx.from`**, so aggregator-routed flow shows the aggregator's EOA.
- **Nobody has ever published a JIT measurement on Sei.** Whatever this produces is the first of its
  kind, which means there is no external number to check it against. Sanity-check aggressively.

---

## 13. Useful SQL

```sql
-- class mix
select klass, count(*), round(avg(duration_s)) avg_dur,
       round(sum(coalesce(window_volume_usd,0))::numeric,0) vol
  from lp_episode group by 1 order by 2 desc;

-- the actual product: short-lived positions that sat through real volume
select e.id, t0.symbol||'/'||t1.symbol pair, encode(e.owner,'hex') owner,
       e.duration_s, round(e.notional_open_usd::numeric,0) notional,
       round(e.window_volume_usd::numeric,0) win_vol,
       round(e.in_range_volume_usd::numeric,0) in_range,
       e.swap_count, round(e.spike_ratio::numeric,1) spike,
       round(e.fees_usd::numeric,2) fees, e.fees_exact, e.klass
  from lp_episode e
  join pool p on p.address=e.pool
  join token t0 on t0.address=p.token0 join token t1 on t1.address=p.token1
 where e.closed_ts is not null and e.duration_s <= 3000
   and e.klass not in ('NO_CAPTURE','REBALANCE')
 order by e.window_volume_usd desc nulls last limit 20;

-- repeat offenders
select encode(owner,'hex') wallet, count(*) n,
       round(avg(duration_s)) avg_dur,
       round(sum(fees_usd)::numeric,2) fees
  from lp_episode where closed_ts is not null and klass <> 'NO_CAPTURE'
 group by 1 having count(*) > 1 order by n desc limit 20;

-- ingest health over time
select date_trunc('minute', ts) m, count(*) swaps, round(sum(amount_usd)::numeric,0) usd
  from swap group by 1 order by 1 desc limit 15;
```

---

## 14. Cheat sheet

```bash
pnpm run doctor                  # check db, schema, rpc, ports — run this first.
                                 # `run` is required: bare `pnpm doctor` is a pnpm
                                 # built-in that silently passes without testing anything
pnpm migrate                     # apply new migrations
pnpm indexer                     # ingest
pnpm api                         # REST + SSE on :8080
pnpm web                         # console on :5173
pnpm dev                         # all three
pnpm check                       # tsc --noEmit          (gate 1)
pnpm lint                        # eslint, type-aware    (gate 2)

START_BLOCK=228297555 pnpm indexer               # start from a specific block (§9.1)
START_BLOCK=228297555 START_BLOCK_FORCE=true pnpm indexer   # ...and rewind an existing watermark

curl -s localhost:8080/v1/health | jq            # lag, counts, rpc health
psql jitswap                                     # poke the data
lsof -ti:8080 | xargs kill                       # free a stuck port (macOS)

# start over from scratch
dropdb jitswap && createdb jitswap && pnpm migrate
```

**Boot order matters.** `api` and `indexer` both run a database preflight and **exit with an
actionable message** rather than starting half-alive. If a process vanishes under `pnpm dev`,
run it alone to see why.

**First run checklist:** `lag` reaches 0 → pools start appearing → `SEI $0.04xx` is non-zero →
`swaps` climbing → open the console on the **1h** preset → swaps ledger fills within a minute →
positions appear as LP activity happens (can take several minutes; LP events are far rarer than swaps).
