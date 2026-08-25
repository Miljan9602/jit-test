# jit-swap

Real-time indexer and console for **JIT / short-lived liquidity on DragonSwap CL (Sei EVM, chain 1329)**.

Watches every wallet that mints a concentrated-liquidity position, tracks the bar as it draws
itself to the right while the position is open, and when the wallet burns it, records what
happened inside that window: swap count, volume, in-range volume, counterparties, fees captured.

The **time gap** is a read-side filter (`duration_s <= G`), never a build step. Changing it in the
UI is an index scan, not a re-index.

---

## Quick start (macOS)

```bash
# 1. Postgres 14+ (Timescale optional — see below)
brew install postgresql@16
brew services start postgresql@16
createdb jitswap

# 2. deps
corepack enable          # gives you pnpm
pnpm install

# 3. config
cp .env.example .env     # DATABASE_URL is commented out on purpose (see below)

# 4. schema
pnpm migrate

# 4b. verify everything before you run it
pnpm run doctor

# 5. run all three (indexer, api, web)
pnpm dev
```

Then open **http://localhost:5173**.

Run them separately if you prefer:

```bash
pnpm indexer   # ingests Sei mainnet
pnpm api       # http://localhost:8080
pnpm web       # http://localhost:5173
```

`DATABASE_URL` is **commented out** in `.env.example` on purpose: it then defaults to
`postgres://$USER@127.0.0.1:5432/jitswap`. A Homebrew Postgres has no `postgres` role — the
superuser is your macOS username — so a hardcoded one is the usual reason a fresh clone does
nothing. To pin it explicitly:

```bash
echo "DATABASE_URL=postgres://$(whoami)@127.0.0.1:5432/jitswap" >> .env
```

**`pnpm run doctor`** checks the database, the schema, every RPC endpoint (including whether it can
actually serve `eth_getLogs`, not just `eth_blockNumber`) and both ports, printing the exact fix
for anything broken. If the console loads but shows nothing, that means the API died — run
`pnpm api` on its own and read the error.

---

## What you should see within a minute

```
[registry] loaded 0 pools, 0 tokens
[indexer] rpc pool: https://evm-rpc-sei.stingray.plus, ...
[indexer] head=228280… watermark=228279… (1200 behind)
[indexer] no backfill by design — starting 1200 blocks back on a cold db
[registry] + USDC / WSEI 0.30%  0xcca2352200a63eb0aaba2d40ba69b1d32174f285
[indexer] blk 228280655 (lag 0) · pools 6 · swaps 135 · lp 24 · episodes 7 open / 5 closed · SEI $0.0471
```

`lag 0` means you are at the chain head. Pools appear as they trade — there is no seed list.

---

## Architecture

```
Sei RPC ──► indexer ──► Postgres ──► api ──► web console
 (pool)     (1 proc)    (+rollups)  (REST    (canvas chart,
                                     + SSE)   pool rail, ledgers)
```

| Package | What it does |
|---|---|
| `packages/shared` | chain constants, ABIs, event topics, CREATE2, db pool, migrations, RPC pool |
| `packages/indexer` | block loop, pool registry, pricing, position state machine, episode engine |
| `packages/api` | Fastify REST + SSE |
| `apps/web` | Vite + TypeScript console (canvas renderer) |
| `db/migrations` | plain SQL, applied in order by `pnpm migrate` |

### Why these choices

**No backfill.** By design. The chart starts when the indexer starts; the region before that is
drawn hatched so it can never be mistaken for "no activity". No public Sei endpoint serves the
factory's deployment block anyway.

**Pools discover themselves.** We never seed a pool list. When an unknown address emits a
`Swap`/`Mint`/`Burn`, we read its `token0/token1/fee` and check that
`CREATE2(factory, keccak(t0,t1,fee), INIT_CODE_HASH)` reproduces its own address. This matters:
**the real Uniswap V3 is also deployed on Sei** and its pools are 99.6% byte-identical. Filtering
by event topic alone silently indexes a rival DEX. DragonSwap's init code hash is
`0x7eeacb23…cf73590` — *not* Uniswap's.

**Sticky, health-gated RPC.** `packages/shared/src/rpc.ts`. The head and the `eth_getLogs` for a
range must come from the *same* node — Sei's public endpoints drift tens of blocks apart, and
mixing them gives you `Unknown block` forever. A node that fails twice is ejected for 60s. The
official endpoint (`evm-rpc.sei-apis.com`) answers `eth_blockNumber` perfectly and fails
`eth_getLogs` essentially always, which is exactly the failure this guards against.

**No reorg handling, but we check.** `finalized == latest` on Sei and no reorg was observed across
hundreds of hash checks. We still store `parent_hash` and assert linkage — ten lines that turn an
unbounded risk into a log line.

**Pool-derived pricing, single hop.** `packages/indexer/src/pricing.ts`. Reference tokens anchor
the graph; every other token is priced through its deepest pool with a whitelisted counterparty.
Deliberately *not* a recursive BFS — the single hop is what preserves the anti-circularity
property that stops a manipulated pool poisoning everything. Swap volume takes the whitelisted
side rather than averaging both.

Sanity check at the time of writing, three independent paths agreeing:
`WBTC/USDC → $78,971` · `WBTC/WSEI ÷ that → SEI $0.0470` · `USDC/WSEI → SEI $0.0472`.

**Idempotent batches.** A batch that fails halfway is retried from the same watermark. Swap and
lp_event inserts are `on conflict do nothing`, and the episode engine skips any log already
written — otherwise a retry creates a second episode for the same position. There is also a
unique index on `(position_key, opened_block)` as a backstop.

---

## Episode model

An **episode** is one position holding non-zero liquidity, from the mint that lifts it off zero to
the burn that returns it to zero (or under `DUST_FRACTION` of its peak — full exits routinely
leave a wei behind, and treating that as still-open silently suppresses real episodes).

Computed at close:

| Field | Meaning |
|---|---|
| `window_volume_usd` | all pool volume between mint and burn |
| `in_range_volume_usd` | only the volume whose tick path crossed this position's range — the part it could actually earn on |
| `spike_ratio` | window volume ÷ trailing baseline rate. `null` until the pool has ≥1h of history, rather than a fabricated number |
| `fees_usd` | exact when Collect and Burn share a transaction (`Collect − Burn`), pro-rata estimate otherwise; `fees_exact` says which |
| `dominance` | position liquidity ÷ pool active liquidity at open |
| `remint_ratio` | how much of the withdrawn notional the same owner puts back into the same pool within `REMINT_WINDOW_S` |

### Classes

| Class | Rule |
|---|---|
| `NO_CAPTURE` | **zero swaps crossed it** — checked first, whatever the duration |
| `ATOMIC_JIT` | same block |
| `FAST_JIT` | ≤ 2s **and** dominance ≥ 2 **and** fees > 0 |
| `SHORT_LIVED` | ≤ 60s |
| `EPISODIC` | ≤ 6h |
| `PASSIVE` | longer |
| `REBALANCE` | `remint_ratio ≥ 0.7` — overrides the above |

`NO_CAPTURE` exists because same-block vault churn was being labelled `ATOMIC_JIT`. A position no
swap ever crossed captured nothing and is not JIT, whatever its duration says.

`REBALANCE` is the ALM discriminator. Steer-style vaults rebalance constantly and are entirely
legitimate; without this they drown the signal. **JIT ends with capital leaving the pool; a
rebalance ends with it re-entering in a different range.** They are classified, never discarded.

---

## API

| Endpoint | Purpose |
|---|---|
| `GET /v1/health` | watermark, lag, data start, rpc node health |
| `GET /v1/pools` | registry + 24h volume + live position count |
| `GET /v1/series?from&to&step&pool` | chart buckets (dense — empty buckets are real points) |
| `GET /v1/positions?from&to&max_duration_s&min_spike&min_notional&class&pool&owner&include_open` | the swimlane |
| `GET /v1/positions/:id` | full breakdown + counterparties + transactions |
| `GET /v1/swaps`, `GET /v1/lp-events` | raw ledgers |
| `GET /v1/wallets/:addr` | wallet profile |
| `GET /v1/stream` | SSE: `head`, `swaps`, `positions` |

SSE rather than WebSocket because `Last-Event-ID` makes resume-from-cursor a protocol feature.
Postgres `LISTEN/NOTIFY` is deliberately not the transport — it isn't persisted, so a one-second
disconnect drops events silently. **Serve `/v1/stream` over HTTP/2 in production** (HTTP/1.1 caps
~6 connections per origin) and disable proxy buffering on that route.

---

## TimescaleDB (optional)

The schema runs on plain Postgres. `001_init.sql` ends with a guarded block: if the `timescaledb`
extension is available it is enabled and `swap` / `lp_event` become hypertables. Nothing else
changes — rollups are maintained incrementally by the indexer either way, so behaviour is
identical. `pnpm migrate` prints which mode you are in.

To add it later: `brew install timescaledb`, follow `timescaledb-tune`, then re-run `pnpm migrate`.

---

## Configuration

| Var | Default | Notes |
|---|---|---|
| `DATABASE_URL` | `postgres://postgres@127.0.0.1:5432/jitswap` | |
| `RPC_PRIMARY` / `RPC_FALLBACK` / `RPC_FALLBACK_2` | stingray / stakeme / drpc | see below |
| `START_BEHIND_HEAD` | `1200` | blocks back on a cold db (~10 min) |
| `LOG_RANGE` | `1900` | node-enforced ceiling is 2000; do not raise |
| `DUST_FRACTION` | `0.01` | liquidity ≤ peak × this counts as a full exit. Changing it *is* a rebuild, which is why it is not a UI control |
| `REMINT_WINDOW_S` | `900` | look-forward for the rebalance discriminator |

### RPC

Public Sei endpoints are unreliable for `eth_getLogs` — during development they variously returned
`server too busy`, `Unknown block`, and `no backend is currently healthy`. The pool rotates and
health-gates them, but **for anything beyond a demo, buy an archive-capable endpoint** and put it
in `RPC_PRIMARY`. Verify with a trial key first; measure `eth_getLogs` over a 1900-block range,
not just `eth_blockNumber`.

---

## Known gaps

- **No warm start.** Positions already open when you start are unknown, so their eventual burn
  produces no episode. `position.pre_history` exists for this; the boot-time enumeration of
  `NPM.tokenByIndex` → `positions()` through Multicall3 is not implemented yet.
- **Multi-position transactions.** When one tx touches several NFT positions we match pool events
  to NPM events on exact amounts. Identical amounts in one tx would be ambiguous; rare, unhandled.
- **Counterparty attribution** uses `tx.from`, so a router-batched trade is attributed to the EOA
  that sent it, which is what you want, but an aggregator's own address will appear for flows
  routed through it.
- **No pagination.** `/v1/positions` caps at 2000 rows. Keyset cursors are designed for but not
  built.
