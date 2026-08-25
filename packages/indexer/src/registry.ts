import type { Address } from "viem";
import { getAddress } from "viem";
import {
  ERC20_ABI, POOL_ABI, REFERENCE_TOKENS, computePoolAddress, makeClient,
} from "../../shared/src/chain.ts";
import { q, hexToBytea, byteaToHex, type Q } from "../../shared/src/db.ts";
import { createLogger } from "../../shared/src/logger.ts";
import { env } from "../../shared/src/config.ts";

const log = createLogger({ name: "registry", level: env().LOG_LEVEL });

export type TokenRow = {
  address: Address; symbol: string; name: string; decimals: number; isReference: boolean;
};
export type PoolRow = {
  address: Address; token0: Address; token1: Address; fee: number; tickSpacing: number;
  sqrtPriceX96: bigint; tick: number; liquidity: bigint;
};

const REF = new Set(REFERENCE_TOKENS.map((a) => a.toLowerCase()));

/* Row shapes for the two SELECTs below. bytea comes back as Buffer; numeric comes back as a
   string because db.ts pins the numeric type parser — never as a float. */
type TokenDbRow = {
  address: Buffer; symbol: string; name: string | null; decimals: number; is_reference: boolean;
};
type PoolDbRow = {
  address: Buffer; token0: Buffer; token1: Buffer; fee: number; tick_spacing: number;
  sqrt_price_x96: string | null; tick: number | null; liquidity: string | null;
};

/**
 * Pools reveal themselves through activity — we never backfill PoolCreated.
 * An unknown emitter is admitted only if CREATE2(token0,token1,fee) with
 * DragonSwap's init code hash reproduces its own address. That is what keeps
 * the real Uniswap V3 deployment on Sei out of our tables.
 */
export class Registry {
  tokens = new Map<string, TokenRow>();
  pools = new Map<string, PoolRow>();
  private rejected = new Set<string>();
  private client = makeClient();

  async load() {
    for (const r of await q<TokenDbRow>("select * from token")) {
      this.tokens.set(byteaToHex(r.address).toLowerCase(), {
        address: getAddress(byteaToHex(r.address)),
        symbol: r.symbol, name: r.name ?? "", decimals: r.decimals, isReference: r.is_reference,
      });
    }
    for (const r of await q<PoolDbRow>("select * from pool where create2_ok")) {
      const a = byteaToHex(r.address);
      this.pools.set(a.toLowerCase(), {
        address: getAddress(a),
        token0: getAddress(byteaToHex(r.token0)),
        token1: getAddress(byteaToHex(r.token1)),
        fee: r.fee, tickSpacing: r.tick_spacing,
        sqrtPriceX96: BigInt(r.sqrt_price_x96 ?? 0),
        tick: r.tick ?? 0,
        liquidity: BigInt(r.liquidity ?? 0),
      });
    }
    log.info({ pools: this.pools.size, tokens: this.tokens.size }, "loaded");
  }

  /** Drop in-memory state and re-read it, after a batch rolled back. See Engine.reload(). */
  async reload() {
    this.tokens.clear();
    this.pools.clear();
    this.rejected.clear();
    await this.load();
  }

  isPool(addr: string) { return this.pools.has(addr.toLowerCase()); }
  get(addr: string) { return this.pools.get(addr.toLowerCase()); }

  /** Verify + register an unknown emitter. Returns null if it is not ours. */
  async admit(addr: Address, client: Q): Promise<PoolRow | null> {
    const key = addr.toLowerCase();
    const cached = this.pools.get(key);
    if (cached) return cached;
    if (this.rejected.has(key)) return null;

    let token0: Address, token1: Address, fee: number, tickSpacing: number;
    try {
      const [t0, t1, f, ts] = await Promise.all([
        this.client.readContract({ address: addr, abi: POOL_ABI, functionName: "token0" }),
        this.client.readContract({ address: addr, abi: POOL_ABI, functionName: "token1" }),
        this.client.readContract({ address: addr, abi: POOL_ABI, functionName: "fee" }),
        this.client.readContract({ address: addr, abi: POOL_ABI, functionName: "tickSpacing" }),
      ]);
      token0 = t0; token1 = t1; fee = f; tickSpacing = ts;
    } catch {
      this.rejected.add(key);
      return null;
    }

    const expect = computePoolAddress(token0, token1, fee);
    if (expect.toLowerCase() !== key) {
      this.rejected.add(key);
      log.debug({ addr }, "rejected — CREATE2 mismatch (not a DragonSwap CL pool)");
      return null;
    }

    await this.ensureToken(token0, client);
    await this.ensureToken(token1, client);

    let sqrtPriceX96 = 0n, tick = 0, liquidity = 0n;
    try {
      const [slot0, liq] = await Promise.all([
        this.client.readContract({ address: addr, abi: POOL_ABI, functionName: "slot0" }),
        this.client.readContract({ address: addr, abi: POOL_ABI, functionName: "liquidity" }),
      ]);
      const [sqrt, tickRaw] = slot0;
      sqrtPriceX96 = sqrt;
      tick = tickRaw;
      liquidity = liq;
    } catch { /* pool may be uninitialised */ }

    const row: PoolRow = { address: getAddress(addr), token0, token1, fee, tickSpacing, sqrtPriceX96, tick, liquidity };

    await q(
      `insert into pool(address,token0,token1,fee,tick_spacing,create2_ok,sqrt_price_x96,tick,liquidity)
       values($1,$2,$3,$4,$5,true,$6,$7,$8)
       on conflict (address) do update set create2_ok=true`,
      [hexToBytea(addr), hexToBytea(token0), hexToBytea(token1), fee, tickSpacing,
       sqrtPriceX96.toString(), tick, liquidity.toString()],
      client,
    );
    /* Cache only AFTER the insert is staged. Caching first meant a batch that later rolled back
       left the pool in the Map but not in the table: admit() then short-circuited on every retry
       and never re-inserted, so swaps and lp_events were written referencing a pool row that does
       not exist — breaking invariant 3 in CLAUDE.md 4 and silently dropping that pool from every
       endpoint that joins `pool`, until the process was restarted. */
    this.pools.set(key, row);
    const s0 = this.tokens.get(token0.toLowerCase())?.symbol ?? "?";
    const s1 = this.tokens.get(token1.toLowerCase())?.symbol ?? "?";
    log.info({ pair: `${s0} / ${s1}`, fee: `${(fee / 10000).toFixed(2)}%`, addr }, "pool admitted");
    return row;
  }

  async ensureToken(addr: Address, client: Q): Promise<TokenRow> {
    const key = addr.toLowerCase();
    const hit = this.tokens.get(key);
    if (hit) return hit;

    let symbol = "???", name = "", decimals = 18;
    try {
      const [s, n, d] = await Promise.all([
        this.client.readContract({ address: addr, abi: ERC20_ABI, functionName: "symbol" }),
        this.client.readContract({ address: addr, abi: ERC20_ABI, functionName: "name" }).catch(() => ""),
        this.client.readContract({ address: addr, abi: ERC20_ABI, functionName: "decimals" }),
      ]);
      symbol = s; name = n; decimals = d;
    } catch { /* keep defaults */ }

    const row: TokenRow = { address: getAddress(addr), symbol, name, decimals, isReference: REF.has(key) };
    await q(
      `insert into token(address,symbol,name,decimals,is_reference) values($1,$2,$3,$4,$5)
       on conflict (address) do nothing`,
      [hexToBytea(addr), symbol, name, decimals, row.isReference],
      client,
    );
    this.tokens.set(key, row);   // cache after the write, for the reason in admit()
    return row;
  }

  decimals(addr: Address) { return this.tokens.get(addr.toLowerCase())?.decimals ?? 18; }
  symbol(addr: Address) { return this.tokens.get(addr.toLowerCase())?.symbol ?? "???"; }
}
