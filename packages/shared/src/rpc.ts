/**
 * A tiny JSON-RPC pool with two properties viem's fallback transport does not give us:
 *
 *  1. STICKINESS. head and eth_getLogs must come from the SAME node. Sei's public
 *     endpoints drift tens of blocks apart, so asking node A for the head and node B
 *     for that range gets you "Unknown block" forever.
 *  2. HEALTH GATING. A node that fails twice is ejected for a cooldown instead of
 *     being retried on every batch. The official endpoint fails eth_getLogs ~100%
 *     of the time while answering eth_blockNumber perfectly, which is exactly the
 *     failure this guards against.
 */
import { scrubUrls } from "./errors.ts";
import { invariant } from "./invariant.ts";

export type RpcOpts = { timeoutMs?: number; cooldownMs?: number; failuresToEject?: number };

/** The subset of an eth_getBlockByNumber result the indexer reads. */
export type RawBlock = {
  number: string; timestamp: string; hash: string; parentHash: string;
  transactions?: ({ hash: string; from?: string } | string)[];
};

type Node = { url: string; fails: number; downUntil: number };

/**
 * A JSON-RPC response is untrusted network input, so it enters as `unknown` and is narrowed here
 * exactly once. Typing it `any` meant `j.result` was unchecked everywhere downstream — including
 * the block headers whose timestamps become every episode's clock.
 */
type JsonRpcResponse = { result?: unknown; error?: { code: number; message: string } };

function asRpcResponse(value: unknown): JsonRpcResponse {
  if (typeof value !== "object" || value === null) throw new Error("rpc: response is not an object");
  return value;
}

export type RpcParam = string | number | boolean | null | Record<string, unknown> | readonly unknown[];

export class RpcPool {
  private nodes: Node[];
  private idx = 0;

  private readonly opts: RpcOpts;

  constructor(urls: string[], opts: RpcOpts = {}) {
    this.opts = opts;
    this.nodes = urls.filter(Boolean).map((url) => ({ url, fails: 0, downUntil: 0 }));
    if (!this.nodes.length) throw new Error("RpcPool: no urls configured");
  }

  get current(): string {
    return this.nodes[this.idx]?.url ?? invariant(this.nodes[0], "RpcPool has at least one node").url;
  }
  get status() {
    return this.nodes.map((n) => ({ url: n.url, healthy: Date.now() >= n.downUntil, fails: n.fails }));
  }

  private nextHealthy(): Node | null {
    const now = Date.now();
    for (let i = 0; i < this.nodes.length; i++) {
      const j = (this.idx + i) % this.nodes.length;
      const node = this.nodes[j];    
      if (node && now >= node.downUntil) { this.idx = j; return node; }
    }
    return null;
  }

  /** One call, on the sticky node, failing over only when it actually breaks. */
  async call<T>(method: string, params: RpcParam[]): Promise<T> {
    const timeout = this.opts.timeoutMs ?? 25_000;
    const cooldown = this.opts.cooldownMs ?? 60_000;
    const limit = this.opts.failuresToEject ?? 2;

    let lastErr: Error | null = null;
    for (let attempt = 0; attempt < this.nodes.length * 2; attempt++) {
      const node = this.nextHealthy();
      if (!node) {
        // everyone is cooling down; wait for the soonest one
        const soonest = Math.min(...this.nodes.map((n) => n.downUntil));
        const wait = Math.max(500, soonest - Date.now());
        await new Promise((r) => setTimeout(r, Math.min(wait, 5000)));
        for (const n of this.nodes) if (Date.now() >= n.downUntil) n.fails = 0;
        continue;
      }

      const ctrl = new AbortController();
      const t = setTimeout(() => { ctrl.abort(); }, timeout);
      try {
        const res = await fetch(node.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          signal: ctrl.signal,
        });
        clearTimeout(t);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const j = asRpcResponse(await res.json());
        /* A paid endpoint carries its API key in the URL path, and providers echo the request URL
           back in error bodies — scrub before this string can reach a log or an HTTP response. */
        if (j.error) throw new Error(scrubUrls(`${j.error.code}: ${j.error.message}`));
        node.fails = 0;
        return j.result as T;
      } catch (e) {
        clearTimeout(t);
        lastErr = e as Error;
        node.fails++;
        if (node.fails >= limit) {
          node.downUntil = Date.now() + cooldown;
          node.fails = 0;
          this.idx = (this.idx + 1) % this.nodes.length;
        }
      }
    }
    throw lastErr ?? new Error("RpcPool: all nodes failed");
  }

  async blockNumber(): Promise<number> {
    return parseInt(await this.call<string>("eth_blockNumber", []), 16);
  }

  async getLogs(fromBlock: number, toBlock: number, topic0: string[]): Promise<unknown[]> {
    return this.call<unknown[]>("eth_getLogs", [{
      fromBlock: "0x" + fromBlock.toString(16),
      toBlock: "0x" + toBlock.toString(16),
      topics: [topic0],
    }]);
  }

  async getBlocks(numbers: number[]): Promise<RawBlock[]> {
    if (!numbers.length) return [];
    /* one batched request keeps head and headers on the same node */
    const body = numbers.map((n, i) => ({
      jsonrpc: "2.0", id: i + 1, method: "eth_getBlockByNumber",
      params: ["0x" + n.toString(16), true],
    }));
    const timeout = this.opts.timeoutMs ?? 25_000;
    for (const _attempt of this.nodes) {
      const node = this.nextHealthy();
      if (!node) { await new Promise((r) => setTimeout(r, 800)); continue; }
      const ctrl = new AbortController();
      const t = setTimeout(() => { ctrl.abort(); }, timeout);
      try {
        const res = await fetch(node.url, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify(body), signal: ctrl.signal,
        });
        clearTimeout(t);
        const parsed: unknown = await res.json();
        const arr = (Array.isArray(parsed) ? parsed : [parsed]).map(asRpcResponse);
        const out = arr.flatMap((r) => (r.result == null ? [] : [r.result as RawBlock]));
        /**
         * A PARTIAL answer is a failure, not a success.
         *
         * Most public nodes cap JSON-RPC batches (commonly 100 items). Accepting whatever came
         * back meant the caller built its block map from a fraction of the range, `processBatch`
         * skipped every log whose block was missing, and the watermark then committed past them —
         * mints, burns and swaps gone with no error line anywhere, and never re-read.
         */
        if (out.length === numbers.length) { node.fails = 0; return out; }
        throw new Error(`partial batch: ${out.length}/${numbers.length} blocks returned`);
      } catch {
        clearTimeout(t);
        node.fails++;
        if (node.fails >= (this.opts.failuresToEject ?? 2)) {
          node.downUntil = Date.now() + (this.opts.cooldownMs ?? 60_000);
          node.fails = 0;
          this.idx = (this.idx + 1) % this.nodes.length;
        }
      }
    }
    /* Last resort: one at a time, on the sticky node. Still all-or-nothing — a header we cannot
       fetch is a block we cannot attribute, so the caller must retry the range rather than
       advance over it. */
    const out: RawBlock[] = [];
    for (const n of numbers) {
      const r = await this.call<RawBlock | null>("eth_getBlockByNumber", ["0x" + n.toString(16), true]);
      if (!r) throw new Error(`block ${n} returned null`);
      out.push(r);
    }
    return out;
  }
}

/** @deprecated Import `rpcUrls` from config.ts — this exists only so older call sites resolve. */
export { rpcUrls as rpcUrlsFromEnv } from "./config.ts";
