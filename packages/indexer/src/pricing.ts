import type { Address } from "viem";
import { REFERENCE_TOKENS, STABLES, WSEI } from "../../shared/src/chain.ts";
import type { Registry, PoolRow } from "./registry.ts";

const Q96 = 2 ** 96;
const stable = new Set(STABLES.map((a) => a.toLowerCase()));
const refs = new Set(REFERENCE_TOKENS.map((a) => a.toLowerCase()));
const wsei = WSEI.toLowerCase();

/** price of token0 expressed in token1, decimals-adjusted */
export function priceFromSqrt(sqrtPriceX96: bigint, dec0: number, dec1: number): number {
  if (sqrtPriceX96 <= 0n) return 0;
  const s = Number(sqrtPriceX96) / Q96;
  return s * s * 10 ** (dec0 - dec1);
}

/**
 * Pool-derived pricing, the Uniswap V3 subgraph method.
 *
 * findEthPerToken is commonly described as recursive. It is not — it is a
 * SINGLE-HOP max-depth scan, and that is deliberate: the depth comes from an
 * inductive invariant (a whitelisted token's pools only have whitelisted
 * counterparties), and turning it into a real BFS breaks the anti-circularity
 * property that keeps a manipulated pool from poisoning the whole graph.
 */
export class Pricer {
  private seiUsd = 0;
  private derivedSei = new Map<string, number>();   // token -> price in WSEI

  /* Explicit field, not a constructor parameter property — see the note in engine.ts. */
  private readonly reg: Registry;
  constructor(reg: Registry) { this.reg = reg; }

  /** Recompute anchors from current pool state. Cheap; called once per batch. */
  refresh() {
    // 1. SEI/USD from the deepest stable<->WSEI pool
    let best = 0n, price = 0;
    for (const p of this.reg.pools.values()) {
      const a = p.token0.toLowerCase(), b = p.token1.toLowerCase();
      const isPair = (a === wsei && stable.has(b)) || (b === wsei && stable.has(a));
      if (!isPair || p.liquidity <= best || p.sqrtPriceX96 === 0n) continue;
      const d0 = this.reg.decimals(p.token0), d1 = this.reg.decimals(p.token1);
      const p0in1 = priceFromSqrt(p.sqrtPriceX96, d0, d1);
      if (!isFinite(p0in1) || p0in1 <= 0) continue;
      best = p.liquidity;
      price = a === wsei ? p0in1 : 1 / p0in1;       // USD per WSEI
    }
    if (price > 0) this.seiUsd = price;

    // 2. every other token: deepest pool that has a whitelisted counterparty
    const bestFor = new Map<string, { liq: bigint; sei: number }>();
    for (const p of this.reg.pools.values()) {
      if (p.sqrtPriceX96 === 0n) continue;
      const d0 = this.reg.decimals(p.token0), d1 = this.reg.decimals(p.token1);
      const p0in1 = priceFromSqrt(p.sqrtPriceX96, d0, d1);
      if (!isFinite(p0in1) || p0in1 <= 0) continue;

      const pairs: [Address, Address, number][] = [
        [p.token0, p.token1, p0in1],
        [p.token1, p.token0, 1 / p0in1],
      ];
      for (const [tok, counter, priceInCounter] of pairs) {
        const tk = tok.toLowerCase(), ck = counter.toLowerCase();
        if (!refs.has(ck) || refs.has(tk)) continue;         // single hop, whitelisted counterparty
        const counterSei = this.refTokenInSei(ck);
        if (!counterSei) continue;
        const prev = bestFor.get(tk);
        if (!prev || p.liquidity > prev.liq) {
          bestFor.set(tk, { liq: p.liquidity, sei: priceInCounter * counterSei });
        }
      }
    }
    for (const [k, v] of bestFor) this.derivedSei.set(k, v.sei);
  }

  /** WSEI-denominated price of a reference token. */
  private refTokenInSei(key: string): number {
    if (key === wsei) return 1;
    if (stable.has(key)) return this.seiUsd > 0 ? 1 / this.seiUsd : 0;
    // WETH / WBTC: derive from their deepest pool against WSEI or a stable
    let best = 0n, out = 0;
    for (const p of this.reg.pools.values()) {
      const a = p.token0.toLowerCase(), b = p.token1.toLowerCase();
      if (a !== key && b !== key) continue;
      const other = a === key ? b : a;
      if (other !== wsei && !stable.has(other)) continue;
      if (p.liquidity <= best || p.sqrtPriceX96 === 0n) continue;
      const d0 = this.reg.decimals(p.token0), d1 = this.reg.decimals(p.token1);
      const p0in1 = priceFromSqrt(p.sqrtPriceX96, d0, d1);
      if (!isFinite(p0in1) || p0in1 <= 0) continue;
      const priceInOther = a === key ? p0in1 : 1 / p0in1;
      best = p.liquidity;
      out = other === wsei ? priceInOther : (this.seiUsd > 0 ? priceInOther / this.seiUsd : 0);
    }
    return out;
  }

  /** USD price of one whole token, or 0 if we refuse to price it. */
  usd(token: Address): number {
    const k = token.toLowerCase();
    if (stable.has(k)) return 1;
    if (k === wsei) return this.seiUsd;
    if (refs.has(k)) return this.refTokenInSei(k) * this.seiUsd;
    const sei = this.derivedSei.get(k);
    return sei ? sei * this.seiUsd : 0;
  }

  get seiPriceUsd() { return this.seiUsd; }

  /**
   * Value a swap. Takes the whitelisted side rather than averaging both, so a
   * manipulated long-tail token cannot inflate volume.
   */
  swapUsd(p: PoolRow, amount0: bigint, amount1: bigint): { usd: number; tracked: boolean } {
    const d0 = this.reg.decimals(p.token0), d1 = this.reg.decimals(p.token1);
    const a0 = Math.abs(Number(amount0)) / 10 ** d0;
    const a1 = Math.abs(Number(amount1)) / 10 ** d1;
    const p0 = this.usd(p.token0), p1 = this.usd(p.token1);
    const r0 = refs.has(p.token0.toLowerCase()), r1 = refs.has(p.token1.toLowerCase());

    if (r0 && p0 > 0) return { usd: a0 * p0, tracked: true };
    if (r1 && p1 > 0) return { usd: a1 * p1, tracked: true };
    if (p0 > 0) return { usd: a0 * p0, tracked: false };
    if (p1 > 0) return { usd: a1 * p1, tracked: false };
    return { usd: 0, tracked: false };
  }

  /** Value both legs of an LP event. */
  lpUsd(p: PoolRow, amount0: bigint, amount1: bigint): number {
    const d0 = this.reg.decimals(p.token0), d1 = this.reg.decimals(p.token1);
    const a0 = Math.abs(Number(amount0)) / 10 ** d0;
    const a1 = Math.abs(Number(amount1)) / 10 ** d1;
    return a0 * this.usd(p.token0) + a1 * this.usd(p.token1);
  }
}
