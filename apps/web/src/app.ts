/* Tickwatch console — the approved prototype's renderer, backed by the real API. */

/* ------------------------------------------------------------------- types */
type Pool = {
  address: string; pair: string; token0: string; token1: string;
  decimals0: number; decimals1: number; fee: number; feeLabel: string;
  tickSpacing: number; volume24hUsd: number; swapCount: number; openPositions: number;
  sqrtPriceX96: string | null;
};
type Health = {
  watermark: number | null; head: number | null; lagBlocks: number | null;
  dataStartTs: number | null; lastSwapTs: number | null; blockMs: number;
};
type Bucket = { t: number; volume: number; fees: number; swaps: number; traders: number; closeSqrt: string | null };
type Position = {
  id: number; pool: string; pair: string; feeLabel: string; owner: string;
  openedTs: number; closedTs: number | null; openedBlock: number; closedBlock: number | null;
  durationS: number | null; isOpen: boolean; tickLower: number; tickUpper: number;
  widthRatio: number | null; notionalOpenUsd: number | null; notionalCloseUsd: number | null;
  feesUsd: number | null; feesExact: boolean; windowVolumeUsd: number | null;
  inRangeVolumeUsd: number | null; swapCount: number | null; counterparties: number | null;
  spikeRatio: number | null; dominance: number | null; klass: string; score: number | null;
  remintRatio: number | null; feeCaptureShare: number | null; feePerCapitalSec: number | null;
  lane?: number; expired?: boolean; elapsed?: number;
};
type PositionSwap = {
  ts: number; block: number; logIndex: number; tx: string; trader: string;
  side: string; amountUsd: number | null; inRange: boolean;
  tickBefore: number; tickAfter: number;
};
type PositionDetail = {
  position: Position & { metricsLive?: boolean };
  counterparties: { address: string; usd: number; swaps: number }[];
  swaps: PositionSwap[];
  swapsTruncated: boolean;
  events: { ts: number; action: string; tx: string; valueUsd: number | null; liquidityDelta: string }[];
};
type WalletDetail = {
  address: string; episodes: number; notionalUsd: number; feesUsd: number;
  medianDurationS: number | null;
  positions: (Pick<Position, "id" | "pair" | "feeLabel" | "openedTs" | "closedTs" | "durationS" | "isOpen" | "notionalOpenUsd" | "feesUsd" | "klass" | "score">)[];
};
type Swap = { ts: number; block: number; tx: string; pool: string; pair: string; trader: string; side: string; amountUsd: number | null; price: number | null };
type LpEvent = { ts: number; block: number; tx: string; pool: string; pair: string; action: string; owner: string; tickLower: number; tickUpper: number; tickSpacing: number; valueUsd: number | null; episodeId: number | null };

/* --------------------------------------------------------------------- api */
const API = "";
async function get<T>(path: string): Promise<T> {
  const r = await fetch(API + path);
  if (!r.ok) throw new Error(`${path} -> ${r.status}`);
  return await (r.json() as Promise<T>);
}

/* ------------------------------------------------------------------- utils */
const $ = (id: string): HTMLElement => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing element #${id}`);   // a typo'd id is a build-time mistake
  return el;
};
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const pad2 = (n: number) => String(n).padStart(2, "0");
const BLOCK_MS = 525.8;

const fmtUSD = (v: number | null | undefined) => {
  if (v == null || !isFinite(v)) return "—";
  const a = Math.abs(v);
  if (a >= 1e9) return "$" + (v / 1e9).toFixed(2) + "b";
  if (a >= 1e6) return "$" + (v / 1e6).toFixed(2) + "m";
  if (a >= 1e3) return "$" + (v / 1e3).toFixed(1) + "k";
  return "$" + v.toFixed(a < 10 ? 2 : 0);
};
function fmtDur(s: number | null | undefined) {
  if (s == null) return "—";
  if (s < 1) return Math.round(s * 1000) + "ms";
  if (s < 60) return s.toFixed(s < 10 ? 1 : 0) + "s";
  if (s < 3600) return Math.floor(s / 60) + "m " + (Math.round(s % 60) ? Math.round(s % 60) + "s" : "");
  if (s < 86400) return (s / 3600).toFixed(1) + "h";
  return (s / 86400).toFixed(1) + "d";
}
function gapLabel(s: number) {
  if (s <= 1) return "1 blk";
  if (s <= 2) return "3 blk";
  if (s < 60) return s.toFixed(0) + "s";
  if (s < 3600) return Math.round(s / 60) + "m";
  return (s / 3600).toFixed(s % 3600 ? 1 : 0) + "h";
}
const tsHMS = (t: number) => { const d = new Date(t * 1000); return pad2(d.getUTCHours()) + ":" + pad2(d.getUTCMinutes()) + ":" + pad2(d.getUTCSeconds()); };
const tsFull = (t: number) => { const d = new Date(t * 1000); return d.getUTCFullYear() + "-" + pad2(d.getUTCMonth() + 1) + "-" + pad2(d.getUTCDate()) + " " + tsHMS(t) + "Z"; };
const shortAddr = (a: string) => (a && a.length > 12 ? a.slice(0, 6) + "…" + a.slice(-4) : a || "—");

/**
 * Escape before ANY interpolation into innerHTML.
 *
 * `pair` is `${symbol0} / ${symbol1}`, and a token symbol is whatever an arbitrary ERC-20's
 * symbol() returned. Anyone can deploy a token whose symbol is `<img src=x onerror=...>`, create
 * a real DragonSwap pool against WSEI — which passes CREATE2 admission because it IS a genuine
 * pool — and do one swap. The payload then executed in this console on the next render. Token
 * symbols are attacker-controlled input, not chrome.
 */
const esc = (v: string | number | null | undefined): string =>
  String(v ?? "").replace(/[&<>"']/g, (c) =>
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;");
const fmtPrice = (p: number) => (p >= 1000 ? p.toFixed(0) : p >= 2 ? p.toFixed(3) : p.toFixed(6));

function priceFromSqrt(sq: string | null, d0: number, d1: number): number {
  if (!sq) return 0;
  const s = Number(sq) / 2 ** 96;
  return s * s * 10 ** (d0 - d1);
}

const CLASSES = {
  ATOMIC_JIT:  { lbl: "ATOMIC",   cls: "t-atomic", key: "--ember" },
  FAST_JIT:    { lbl: "FAST JIT", cls: "t-fast",   key: "--ember" },
  SHORT_LIVED: { lbl: "SHORT",    cls: "t-short",  key: "--amber" },
  EPISODIC:    { lbl: "EPISODIC", cls: "t-epi",    key: "--kelp" },
  REBALANCE:   { lbl: "REBAL",    cls: "t-reb",    key: "--violet" },
  NO_CAPTURE:  { lbl: "NO CAP",   cls: "t-pass",   key: "--ink-3" },
  PASSIVE:     { lbl: "PASSIVE",  cls: "t-pass",   key: "--ink-3" },
  OPEN:        { lbl: "OPEN",     cls: "t-live",   key: "--live" },
} as const satisfies Record<string, { lbl: string; cls: string; key: string }>;

type ClassKey = keyof typeof CLASSES;
/** Total lookup: an unrecognised klass from the API renders as PASSIVE rather than crashing. */
const classOf = (k: string): (typeof CLASSES)[ClassKey] =>
  (CLASSES as Record<string, (typeof CLASSES)[ClassKey] | undefined>)[k] ?? CLASSES.PASSIVE;

/* ------------------------------------------------------------------- state */
const S = {
  pools: [] as Pool[],
  pool: null as Pool | null,
  allPools: false,
  gapS: 3000,
  spikeMin: 0,
  notMin: 0,
  classes: new Set(["ATOMIC_JIT", "FAST_JIT", "SHORT_LIVED", "EPISODIC", "NO_CAPTURE"]),
  showOpen: true,
  now: Math.floor(Date.now() / 1000),
  dataStart: Math.floor(Date.now() / 1000),
  viewStart: Math.floor(Date.now() / 1000) - 3600,
  viewSpan: 3600,
  live: true,
  follow: true,
  tier: "1m",
  mouse: null as { x: number; y: number } | null,
  hoverEp: null as Position | null,
  loading: false,
};

const DATA = {
  buckets: [] as Bucket[],
  step: 60,
  positions: [] as Position[],
  lanes: 1,
  openCount: 0,
  swaps: [] as Swap[],
  lpEvents: [] as LpEvent[],
  volMax: 1, pLo: 0, pHi: 1, totalVol: 0,
};

/* ---------------------------------------------------------------- fetching */
const TIERS = [1, 5, 15, 60, 300, 900, 3600, 14400, 86400];
function pickStep(span: number, widthPx: number): number {
  const want = span / Math.max(40, widthPx / 6);
  let best = 1, bd = Infinity;
  for (const t of TIERS) { const d = Math.abs(Math.log(t / want)); if (d < bd) { bd = d; best = t; } }
  return best;
}

let fetchSeq = 0;
let fetchTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleFetch(immediate = false) {
  clearTimeout(fetchTimer);
  fetchTimer = setTimeout(() => { void fetchAll(); }, immediate ? 0 : 160);
}

async function fetchAll() {
  const seq = ++fetchSeq;
  const from = Math.floor(S.viewStart);
  const to = Math.ceil(S.viewStart + S.viewSpan);
  /* S.now advances by a fractional delta each animation frame; every query bound is whole
     seconds, so floor here rather than shipping 1787671227.6267006 to the API. */
  const nowS = Math.floor(S.now);
  const step = pickStep(S.viewSpan, L.plotW || 900);
  S.tier = step >= 86400 ? "1d" : step >= 3600 ? (step / 3600) + "h" : step >= 60 ? (step / 60) + "m" : step + "s";
  const poolQ = S.allPools || !S.pool ? "" : `&pool=${S.pool.address}`;

  const cls = [...S.classes].join(",");
  const qs =
    `from=${from}&to=${to}` +
    `&max_duration_s=${Math.round(S.gapS)}` +
    (S.spikeMin > 0 ? `&min_spike=${S.spikeMin}` : "") +
    `&min_notional=${S.notMin}` +
    (cls ? `&class=${cls}` : "&class=__none__") +
    `&include_open=${S.showOpen ? 1 : 0}${poolQ}`;

  S.loading = true;
  try {
    const [series, positions, swaps, lp] = await Promise.all([
      get<{ step: number; buckets: Bucket[] }>(`/v1/series?from=${from}&to=${to}&step=${step}${poolQ}`),
      get<{ positions: Position[] }>(`/v1/positions?${qs}`),
      get<{ swaps: Swap[] }>(`/v1/swaps?from=${from}&to=${Math.min(to, nowS)}&limit=150${poolQ}`),
      get<{ events: LpEvent[] }>(`/v1/lp-events?from=${from}&to=${Math.min(to, nowS)}&limit=150${poolQ}`),
    ]);
    if (seq !== fetchSeq) return;                 // a newer viewport won

    DATA.step = series.step;
    DATA.buckets = densify(series.buckets, from, to, series.step);
    DATA.positions = positions.positions;
    DATA.swaps = swaps.swaps;
    DATA.lpEvents = lp.events;
    recompute();
    renderLedgers();
    updKPIs();
    draw();
    updLegend();
  } catch (e) {
    console.error("fetch failed", e);
  } finally {
    S.loading = false;
    $("loadpill").classList.remove("on");
  }
}

/** The axis must not compress quiet periods, so empty buckets are real points. */
function densify(rows: Bucket[], from: number, to: number, step: number): Bucket[] {
  const byT = new Map(rows.map((r) => [r.t, r]));
  const out: Bucket[] = [];
  const start = Math.floor(from / step) * step;
  const n = Math.min(4000, Math.ceil((to - start) / step));
  let lastSqrt: string | null = null;
  for (let i = 0; i < n; i++) {
    const t = start + i * step;
    const hit = byT.get(t);
    if (hit?.closeSqrt) lastSqrt = hit.closeSqrt;
    out.push(hit
      ? { ...hit, closeSqrt: hit.closeSqrt ?? lastSqrt }
      : { t, volume: 0, fees: 0, swaps: 0, traders: 0, closeSqrt: lastSqrt });
  }
  return out;
}

function recompute() {
  let volMax = 0, total = 0, pLo = Infinity, pHi = -Infinity;
  const p = S.pool;
  for (const b of DATA.buckets) {
    if (b.t >= S.now) continue;
    if (b.volume > volMax) volMax = b.volume;
    total += b.volume;
    if (p && !S.allPools && b.closeSqrt) {
      const pr = priceFromSqrt(b.closeSqrt, p.decimals0, p.decimals1);
      if (pr > 0) { if (pr > pHi) pHi = pr; if (pr < pLo) pLo = pr; }
    }
  }
  if (!isFinite(pLo)) { pLo = 0; pHi = 1; }
  const pad = (pHi - pLo) * 0.12 || Math.max(1e-9, pHi * 0.01);
  DATA.pLo = pLo - pad; DATA.pHi = pHi + pad;
  DATA.volMax = volMax || 1; DATA.totalVol = total;

  /* live positions keep drawing to the right; row assignment is stable */
  const eps = DATA.positions.slice().sort((a, b) => a.openedTs - b.openedTs);
  for (const e of eps) {
    e.elapsed = (e.isOpen ? S.now : (e.closedTs ?? S.now)) - e.openedTs;
    e.expired = e.isOpen && e.elapsed > S.gapS;
  }
  const laneEnd: number[] = [];
  const minPxS = S.viewSpan / Math.max(1, L.plotW) * 5;
  for (const e of eps) {
    const visEnd = e.isOpen ? Infinity : e.openedTs + Math.max(e.elapsed ?? 0, minPxS);
    let ln = laneEnd.findIndex((x) => x <= e.openedTs);
    if (ln === -1) { ln = laneEnd.length; laneEnd.push(0); }
    laneEnd[ln] = visEnd; e.lane = ln;
  }
  DATA.positions = eps;
  DATA.lanes = Math.max(1, laneEnd.length);
  DATA.openCount = eps.filter((e) => e.isOpen).length;
  layout();
}

/* ------------------------------------------------------------------ canvas */
type Layout = {
  plotX: number; plotW: number;
  price: { y: number; h: number; show: boolean };
  vol: { y: number; h: number };
  lane: { y: number; h: number };
  axisY: number;
};
type Colors = {
  ink: string; ink2: string; ink3: string; grid: string; rule: string; rule2: string;
  surface: string; surface2: string; ground: string;
  ember: string; kelp: string; amber: string; violet: string;
  line: string; lineHalo: string; fillA: string; fillB: string;
  live: string; liveFill: string; openFill: string; zebra: string;
  /** CLASSES[k].key (a CSS custom-property name) -> resolved colour. */
  byKey: Record<string, string>;
};

const cv = $("cv") as HTMLCanvasElement;
/** Narrow-or-throw: the browser only returns null here if the canvas was already claimed by a
 *  different context type, which would be a coding mistake, not a runtime condition. */
function must<T>(v: T | null | undefined, msg: string): T {
  if (v === null || v === undefined) throw new Error(msg);
  return v;
}
const ctx = must(cv.getContext("2d"), "canvas 2d context unavailable");
let W = 0, H = 0, DPR = 1;
const PAD_L = 10, PAD_R = 68, AXIS_H = 22, GAP = 7, LANE_TOP = 14;
let L: Layout = { plotX: PAD_L, plotW: 800, price: { y: 0, h: 100, show: true }, vol: { y: 0, h: 60 }, lane: { y: 0, h: 80 }, axisY: 200 };
let C: Colors = {} as Colors;

function readColors() {
  const cs = getComputedStyle(document.documentElement);
  const g = (n: string) => cs.getPropertyValue(n).trim();
  const base = {
    ink: g("--ink"), ink2: g("--ink-2"), ink3: g("--ink-3"),
    grid: g("--grid"), rule: g("--rule"), rule2: g("--rule-2"),
    surface: g("--surface"), surface2: g("--surface-2"), ground: g("--ground"),
    ember: g("--ember"), kelp: g("--kelp"), amber: g("--amber"), violet: g("--violet"),
    line: g("--line"), lineHalo: g("--line-halo"), fillA: g("--line-fill-a"), fillB: g("--line-fill-b"),
    live: g("--live"), liveFill: g("--live-fill"), openFill: g("--open-fill"), zebra: g("--zebra"),
  };
  /* byKey maps a CLASSES entry's `key` (a CSS custom-property name) to the resolved colour, so
     drawLanes can go from klass -> colour in one lookup. Built here, with base, so C is never
     half-populated between the two assignments. */
  C = {
    ...base,
    byKey: { "--ember": base.ember, "--kelp": base.kelp, "--amber": base.amber,
             "--violet": base.violet, "--ink-3": base.ink3, "--live": base.live },
  };
}

function laneMetrics() {
  const nl = Math.max(1, DATA.lanes);
  const room = Math.max(8, L.lane.h - LANE_TOP - 4);
  const pitch = clamp(Math.floor(room / nl), 5, 20);
  const gap = pitch >= 15 ? 3 : pitch >= 11 ? 2 : 1;
  return { nl, laneH: clamp(pitch - gap, 4, 17), gap };
}

function resize() {
  const r = $("chartwrap").getBoundingClientRect();
  DPR = Math.min(2, window.devicePixelRatio || 1);
  W = Math.max(320, r.width); H = Math.max(200, r.height);
  cv.width = W * DPR; cv.height = H * DPR;
  cv.style.width = W + "px"; cv.style.height = H + "px";
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  layout(); draw();
}
function layout() {
  const avail = H - AXIS_H;
  const showPrice = !S.allPools;
  const nl = Math.max(1, DATA.lanes);
  const share = avail < 400 ? 0.40 : nl > 12 ? 0.56 : nl > 7 ? 0.50 : 0.46;
  const lh = clamp(nl * 20 + LANE_TOP + 6, 62, Math.round(avail * share));
  const rest = avail - lh - (showPrice ? 2 : 1) * GAP;
  const ph = showPrice ? Math.round(rest * 0.66) : 0;
  const vh = rest - ph;
  L = {
    plotX: PAD_L, plotW: W - PAD_L - PAD_R,
    price: { y: 0, h: ph, show: showPrice },
    vol: { y: showPrice ? ph + GAP : 0, h: vh },
    lane: { y: (showPrice ? ph + GAP : 0) + vh + GAP, h: lh },
    axisY: avail,
  };
}
const xOf = (t: number) => L.plotX + (t - S.viewStart) / S.viewSpan * L.plotW;
const tOf = (x: number) => S.viewStart + (x - L.plotX) / L.plotW * S.viewSpan;
const blockAt = (t: number) => Math.round(headBlock - (S.now - t) * 1000 / BLOCK_MS);
let headBlock = 0;

function rr(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  if (typeof g.roundRect === "function") { g.beginPath(); g.roundRect(x, y, w, h, r); return; }
  g.beginPath(); g.rect(x, y, w, h);
}

function draw() {
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = C.surface; ctx.fillRect(0, 0, W, H);
  drawGrid();
  if (L.price.show) drawPrice();
  drawVol();
  drawLanes();
  drawTimeAxis();
  drawUnloaded();
  drawNowLine();
  drawCross();
  drawTags();
}

function niceTicks(span: number) {
  const c = [1, 5, 15, 30, 60, 300, 900, 1800, 3600, 7200, 14400, 43200, 86400, 172800, 604800, 2592000];
  for (const x of c) if (span / x <= 9) return x;
  return 2592000;
}
function drawGrid() {
  const step = niceTicks(S.viewSpan);
  ctx.strokeStyle = C.grid; ctx.lineWidth = 1; ctx.beginPath();
  for (let t = Math.ceil(S.viewStart / step) * step; t < S.viewStart + S.viewSpan; t += step) {
    const x = Math.round(xOf(t)) + .5; ctx.moveTo(x, 0); ctx.lineTo(x, L.axisY);
  }
  ctx.stroke();
  ctx.strokeStyle = C.rule; ctx.beginPath();
  if (L.price.show) { const y = Math.round(L.price.y + L.price.h) + .5; ctx.moveTo(0, y); ctx.lineTo(W, y); }
  const y2 = Math.round(L.vol.y + L.vol.h) + .5; ctx.moveTo(0, y2); ctx.lineTo(W, y2);
  ctx.stroke();
}

function drawPrice() {
  const P = L.price, bs = DATA.buckets, p = S.pool;
  if (!bs.length || !p) return;
  const span = (DATA.pHi - DATA.pLo) || 1;
  const yOf = (v: number) => P.y + P.h - (v - DATA.pLo) / span * P.h;

  ctx.font = '11px "IBM Plex Mono", monospace'; ctx.textBaseline = "middle";
  ctx.strokeStyle = C.grid; ctx.beginPath();
  for (let i = 0; i <= 4; i++) { const y = Math.round(yOf(DATA.pLo + span * (i / 4))) + .5; ctx.moveTo(0, y); ctx.lineTo(W - PAD_R + 2, y); }
  ctx.stroke();
  ctx.fillStyle = C.ink3; ctx.textAlign = "left";
  for (let i = 0; i <= 4; i++) { const v = DATA.pLo + span * (i / 4); ctx.fillText(fmtPrice(v), W - PAD_R + 9, yOf(v)); }

  const pts: [number, number][] = [];
  for (const b of bs) {
    if (b.t >= S.now || b.t < S.dataStart || !b.closeSqrt) continue;
    const pr = priceFromSqrt(b.closeSqrt, p.decimals0, p.decimals1);
    if (pr > 0) pts.push([xOf(Math.min(b.t + DATA.step / 2, S.now)), yOf(pr)]);
  }
  if (pts.length < 2) return;

  const first = pts[0], lastPt = pts[pts.length - 1];
  if (!first || !lastPt) return;

  const grd = ctx.createLinearGradient(0, P.y, 0, P.y + P.h);
  grd.addColorStop(0, C.fillA); grd.addColorStop(1, C.fillB);
  ctx.beginPath(); ctx.moveTo(first[0], P.y + P.h);
  for (const q of pts) ctx.lineTo(q[0], q[1]);
  ctx.lineTo(lastPt[0], P.y + P.h); ctx.closePath();
  ctx.fillStyle = grd; ctx.fill();

  ctx.beginPath();
  pts.forEach((q, i) => { if (i) ctx.lineTo(q[0], q[1]); else ctx.moveTo(q[0], q[1]); });
  ctx.strokeStyle = C.line; ctx.lineWidth = 1.75; ctx.lineJoin = "round"; ctx.lineCap = "round"; ctx.stroke();

  const [lx, ly] = lastPt;
  ctx.setLineDash([3, 4]); ctx.strokeStyle = C.rule2; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(lx, ly); ctx.lineTo(W - PAD_R, ly); ctx.stroke(); ctx.setLineDash([]);
  ctx.beginPath(); ctx.arc(lx, ly, 6, 0, 6.2832); ctx.fillStyle = C.lineHalo; ctx.fill();
  ctx.beginPath(); ctx.arc(lx, ly, 2.8, 0, 6.2832); ctx.fillStyle = C.line; ctx.fill();

  const last = bs.filter((b) => b.closeSqrt && b.t < S.now).pop();
  if (last) {
    const lbl = fmtPrice(priceFromSqrt(last.closeSqrt, p.decimals0, p.decimals1));
    ctx.font = '10.5px "IBM Plex Mono", monospace';
    const w = ctx.measureText(lbl).width + 14;
    rr(ctx, W - PAD_R + 4, ly - 9, w, 18, 4); ctx.fillStyle = C.line; ctx.fill();
    ctx.fillStyle = "#fff"; ctx.textAlign = "left"; ctx.fillText(lbl, W - PAD_R + 11, ly + .5);
  }
}

function drawVol() {
  const V = L.vol, bs = DATA.buckets;
  if (!bs.length) return;
  const ratios = bs.filter((b) => b.volume > 0).map((b) => b.volume);
  ratios.sort((a, b) => a - b);
  const p80 = ratios[Math.min(ratios.length - 1, Math.floor(ratios.length * 0.8))] ?? 0;
  const bw = Math.max(1, L.plotW / bs.length * 0.72);
  for (const b of bs) {
    if (b.t >= S.now || b.t < S.dataStart) continue;
    const hgt = Math.max(b.volume > 0 ? 1 : 0, (b.volume / DATA.volMax) * (V.h - 4));
    if (hgt <= 0) continue;
    const x = xOf(b.t + DATA.step / 2);
    const hot = b.volume >= p80 && b.volume > 0;
    const wpx = Math.max(1, Math.round(bw));
    ctx.fillStyle = hot ? C.ember : C.ink3;
    ctx.globalAlpha = hot ? .95 : .30;
    if (wpx >= 4 && hgt > 3) { rr(ctx, Math.round(x - bw / 2), Math.round(V.y + V.h - hgt), wpx, Math.round(hgt), Math.min(2, wpx / 2)); ctx.fill(); }
    else ctx.fillRect(Math.round(x - bw / 2), Math.round(V.y + V.h - hgt), wpx, Math.round(hgt));
  }
  ctx.globalAlpha = 1;
  ctx.font = '10.5px "IBM Plex Mono", monospace'; ctx.fillStyle = C.ink3;
  ctx.textAlign = "left"; ctx.textBaseline = "top";
  ctx.fillText(fmtUSD(DATA.volMax), W - PAD_R + 9, V.y + 3);
  ctx.textBaseline = "alphabetic";
  ctx.fillText("0", W - PAD_R + 9, V.y + V.h - 2);
}

const endOf = (e: Position) => (e.isOpen ? S.now : (e.closedTs ?? S.now));

function drawLanes() {
  const LN = L.lane;
  const { laneH, gap } = laneMetrics();
  const pulse = 0.5 + 0.5 * Math.sin(performance.now() / 430);
  ctx.save();
  ctx.beginPath(); ctx.rect(0, LN.y, W - PAD_R + 1, LN.h); ctx.clip();
  ctx.fillStyle = C.zebra;
  for (let ln = 0; ln < DATA.lanes; ln++) {
    if (ln % 2) continue;
    const ry = LN.y + LANE_TOP + ln * (laneH + gap) - 1;
    if (ry + laneH + 2 > LN.y + LN.h) break;
    ctx.fillRect(0, ry, W - PAD_R, laneH + 2);
  }
  ctx.font = '10px "IBM Plex Mono", monospace';

  for (const e of DATA.positions) {
    const x1 = xOf(e.openedTs), x2 = xOf(endOf(e));
    if (x2 < L.plotX - 60 || x1 > W - PAD_R + 60) continue;
    const y = LN.y + LANE_TOP + (e.lane ?? 0) * (laneH + gap);
    if (y + laneH > LN.y + LN.h) continue;
    const w = Math.max(3, x2 - x1);
    const isHover = S.hoverEp?.id === e.id;
    const rad = Math.min(3, laneH / 2, Math.max(1, w / 2));
    const col = e.isOpen ? (e.expired ? C.ink3 : C.live) : (C.byKey[classOf(e.klass).key] ?? C.ink3);

    if (e.isOpen) {
      ctx.globalAlpha = e.expired ? .55 : 1;
      rr(ctx, Math.round(x1), Math.round(y), Math.round(w), laneH, rad);
      ctx.fillStyle = e.expired ? C.surface2 : C.liveFill; ctx.fill();
      ctx.lineWidth = 1.25; ctx.strokeStyle = col;
      if (e.expired) ctx.setLineDash([4, 3]);
      rr(ctx, Math.round(x1) + .5, Math.round(y) + .5, Math.round(w) - 1, laneH - 1, rad);
      ctx.stroke(); ctx.setLineDash([]);
    } else {
      ctx.globalAlpha = isHover ? 1 : clamp(.60 + (e.score ?? 0) / 9 * .40, .60, 1);
      ctx.fillStyle = col;
      rr(ctx, Math.round(x1), Math.round(y), Math.max(2, Math.round(w)), laneH, rad); ctx.fill();
    }
    ctx.globalAlpha = 1;

    if (w >= 11) {
      ctx.save();
      rr(ctx, Math.round(x1), Math.round(y), Math.max(2, Math.round(w)), laneH, rad); ctx.clip();
      ctx.fillStyle = C.kelp; ctx.fillRect(Math.round(x1), Math.round(y), 3, laneH);
      if (!e.isOpen) { ctx.fillStyle = C.ember; ctx.fillRect(Math.round(x2) - 3, Math.round(y), 3, laneH); }
      ctx.restore();
    } else if (!e.isOpen) {
      ctx.fillStyle = C.ember; ctx.fillRect(Math.round(x2) - 1.5, Math.round(y), 1.5, laneH);
    }

    if (e.isOpen && !e.expired) {
      ctx.globalAlpha = .22 + .5 * pulse;
      ctx.beginPath(); ctx.arc(x2, y + laneH / 2, 5.5, 0, 6.2832); ctx.fillStyle = C.live; ctx.fill();
      ctx.globalAlpha = 1;
      ctx.beginPath(); ctx.arc(x2, y + laneH / 2, 2.6, 0, 6.2832); ctx.fillStyle = C.live; ctx.fill();
      const dx = xOf(e.openedTs + S.gapS);
      if (dx > x2 + 2 && dx < W - PAD_R) {
        ctx.strokeStyle = C.ink3; ctx.globalAlpha = .55; ctx.lineWidth = 1; ctx.setLineDash([2, 3]);
        ctx.beginPath(); ctx.moveTo(Math.round(dx) + .5, y - 2); ctx.lineTo(Math.round(dx) + .5, y + laneH + 2);
        ctx.stroke(); ctx.setLineDash([]); ctx.globalAlpha = 1;
      }
    }

    if (x1 < L.plotX - 1 && laneH >= 7) {
      ctx.fillStyle = col; ctx.beginPath();
      ctx.moveTo(L.plotX - 1, y + laneH / 2); ctx.lineTo(L.plotX + 6, y + 1); ctx.lineTo(L.plotX + 6, y + laneH - 1);
      ctx.closePath(); ctx.fill();
    }

    if (isHover) {
      ctx.strokeStyle = C.ink; ctx.lineWidth = 1.4;
      rr(ctx, Math.round(x1) - 2.5, Math.round(y) - 2.5, Math.max(2, Math.round(w)) + 5, laneH + 5, rad + 2);
      ctx.stroke();
    }

    if (laneH >= 10) {
      const txt = e.isOpen
        ? (e.expired ? "past gap · " + fmtDur(e.elapsed) : fmtDur(e.elapsed) + " open · " + fmtUSD(e.notionalOpenUsd))
        : `${e.swapCount ?? 0} swaps · ${fmtUSD(e.windowVolumeUsd)}`;
      const tw = ctx.measureText(txt).width;
      const lx = Math.max(Math.round(x1) + 9, L.plotX + (x1 < L.plotX - 1 ? 12 : 6));
      if (x2 - lx > tw + 10) {
        ctx.textBaseline = "middle"; ctx.textAlign = "left";
        ctx.fillStyle = e.isOpen ? (e.expired ? C.ink3 : C.live) : "#fff";
        ctx.fillText(txt, lx + 3, y + laneH / 2 + .5);
      }
    }
  }
  ctx.restore(); ctx.globalAlpha = 1;

  if (!DATA.positions.length) {
    ctx.font = '11.5px "IBM Plex Mono", monospace'; ctx.fillStyle = C.ink3;
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.fillText("no positions match — widen the gap, drop the filters, or pan", L.plotX + L.plotW / 2, LN.y + LN.h / 2);
  } else if (DATA.positions.length > 1 && DATA.positions.every((e) => e.openedTs < S.viewStart)) {
    ctx.font = '10.5px "IBM Plex Mono", monospace'; ctx.fillStyle = C.ink3;
    ctx.textAlign = "right"; ctx.textBaseline = "top";
    ctx.fillText(`all ${DATA.positions.length} positions opened before this window — zoom out to see mint / burn`,
      W - PAD_R - 6, LN.y + LN.h - 13);
    ctx.textAlign = "left";
  }
}

function drawTimeAxis() {
  const blockPx = (BLOCK_MS / 1000) / (S.viewSpan / L.plotW);
  if (blockPx >= 6 && headBlock) {
    ctx.strokeStyle = C.grid; ctx.lineWidth = 1; ctx.beginPath();
    const t0 = S.viewStart;
    for (let k = 0; k < 600; k++) {
      const t = t0 + k * (BLOCK_MS / 1000);
      const x = xOf(t); if (x > W - PAD_R) break;
      if (x < 0) continue;
      ctx.moveTo(Math.round(x) + .5, L.axisY - 4); ctx.lineTo(Math.round(x) + .5, L.axisY);
    }
    ctx.stroke();
  }
  const step = niceTicks(S.viewSpan);
  ctx.font = '10.5px "IBM Plex Mono", monospace'; ctx.fillStyle = C.ink3;
  ctx.textAlign = "center"; ctx.textBaseline = "top";
  ctx.strokeStyle = C.rule2; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(0, L.axisY + .5); ctx.lineTo(W, L.axisY + .5); ctx.stroke();
  for (let t = Math.ceil(S.viewStart / step) * step; t < S.viewStart + S.viewSpan; t += step) {
    const x = xOf(t); if (x < 26 || x > W - PAD_R) continue;
    const d = new Date(t * 1000);
    const lbl = step >= 86400 ? (d.getUTCMonth() + 1) + "/" + d.getUTCDate()
      : S.viewSpan < 900 ? pad2(d.getUTCHours()) + ":" + pad2(d.getUTCMinutes()) + ":" + pad2(d.getUTCSeconds())
      : pad2(d.getUTCHours()) + ":" + pad2(d.getUTCMinutes());
    ctx.fillText(lbl, x, L.axisY + 5);
  }
  ctx.textAlign = "right";
  ctx.fillText(blockPx >= 6 ? "1 tick = 1 block" : "UTC", W - 4, L.axisY + 5);
}

/** The database starts when the indexer started — there is no history before it. */
function drawUnloaded() {
  if (S.viewStart >= S.dataStart) return;
  const x = Math.min(L.plotX + L.plotW, xOf(S.dataStart));
  if (x <= L.plotX) return;
  ctx.save();
  ctx.beginPath(); ctx.rect(0, 0, x, L.axisY); ctx.clip();
  ctx.fillStyle = C.ground; ctx.globalAlpha = .82; ctx.fillRect(0, 0, x, L.axisY);
  ctx.globalAlpha = .5; ctx.strokeStyle = C.ink3; ctx.lineWidth = 1; ctx.beginPath();
  for (let d = -L.axisY; d < x; d += 9) { ctx.moveTo(d, L.axisY); ctx.lineTo(d + L.axisY, 0); }
  ctx.stroke();
  ctx.globalAlpha = 1; ctx.fillStyle = C.ink3;
  ctx.font = '10.5px "IBM Plex Mono", monospace'; ctx.textAlign = "center"; ctx.textBaseline = "middle";
  if (x > 150) ctx.fillText("before the indexer started — no backfill by design", x / 2, L.axisY / 2);
  ctx.restore();
  ctx.strokeStyle = C.ember; ctx.lineWidth = 1.5; ctx.setLineDash([4, 4]);
  ctx.beginPath(); ctx.moveTo(x + .5, 0); ctx.lineTo(x + .5, L.axisY); ctx.stroke(); ctx.setLineDash([]);
}

function drawNowLine() {
  const x = xOf(S.now);
  if (x < 0 || x > W - PAD_R) return;
  ctx.save();
  ctx.fillStyle = C.ground; ctx.globalAlpha = .55;
  ctx.fillRect(x, 0, Math.max(0, (W - PAD_R) - x), L.axisY);
  ctx.globalAlpha = 1; ctx.strokeStyle = C.live; ctx.lineWidth = 1.25;
  ctx.beginPath(); ctx.moveTo(Math.round(x) + .5, 0); ctx.lineTo(Math.round(x) + .5, L.axisY); ctx.stroke();
  ctx.restore();
}

function drawCross() {
  if (!S.mouse) return;
  const { x, y } = S.mouse;
  if (x < 0 || x > W - PAD_R) return;
  ctx.strokeStyle = C.ink3; ctx.lineWidth = 1; ctx.setLineDash([3, 3]);
  ctx.beginPath(); ctx.moveTo(Math.round(x) + .5, 0); ctx.lineTo(Math.round(x) + .5, L.axisY); ctx.stroke();
  if (L.price.show && y < L.price.h) { ctx.beginPath(); ctx.moveTo(0, Math.round(y) + .5); ctx.lineTo(W - PAD_R, Math.round(y) + .5); ctx.stroke(); }
  ctx.setLineDash([]);
  const t = tOf(x);
  ctx.font = '10.5px "IBM Plex Mono", monospace';
  const lbl = tsHMS(t), w = ctx.measureText(lbl).width + 12;
  ctx.fillStyle = C.ink; ctx.fillRect(x - w / 2, L.axisY + 1, w, AXIS_H - 2);
  ctx.fillStyle = C.surface; ctx.textAlign = "center"; ctx.textBaseline = "middle";
  ctx.fillText(lbl, x, L.axisY + AXIS_H / 2);
}

function drawTags() {
  ctx.font = '9.5px "IBM Plex Mono", monospace'; ctx.fillStyle = C.ink3;
  ctx.textAlign = "left"; ctx.textBaseline = "top";
  const tags: [number, string][] = [];
  if (L.price.show && S.pool) tags.push([L.price.y + 6, `PRICE · ${S.pool.pair}  ${S.pool.feeLabel}`]);
  tags.push([L.vol.y + 5, `VOLUME · ${S.tier} buckets`]);
  const nOpen = DATA.openCount, nClosed = DATA.positions.length - nOpen;
  tags.push([L.lane.y + 2, `POSITIONS · gap ≤ ${gapLabel(S.gapS)} · ${nClosed} closed · ${nOpen} live · ${DATA.lanes} rows`]);
  for (const [y, t] of tags) ctx.fillText(t, L.plotX + 2, y);

  const ky = L.lane.y + 2; let kx = W - PAD_R - 6;
  ctx.textAlign = "right";
  for (const [lbl, col] of [["live", C.live], ["burn", C.ember], ["mint", C.kelp]] as [string, string][]) {
    ctx.fillStyle = C.ink3; ctx.fillText(lbl, kx, ky);
    const tw = ctx.measureText(lbl).width;
    ctx.fillStyle = col; ctx.fillRect(kx - tw - 8, ky + 1, 4, 8);
    kx -= tw + 18;
  }
  ctx.textAlign = "left";
}

/* ------------------------------------------------------------ legend / kpi */
function updLegend() {
  const el = $("legend");
  const t = S.mouse ? tOf(S.mouse.x) : Math.min(S.now, S.viewStart + S.viewSpan) - 0.001;
  const b = DATA.buckets.find((x) => t >= x.t && t < x.t + DATA.step);
  let html = `<div class="ttl">${S.allPools ? "All pools" : (S.pool ? S.pool.pair + "  " + S.pool.feeLabel : "—")}</div>`;
  html += `<div class="rw"><span>${tsFull(Math.floor(t))}</span></div>`;
  if (headBlock) html += `<div class="rw"><span>blk</span><b>${blockAt(t).toLocaleString("en-US")}</b></div>`;
  if (b && t < S.now && t >= S.dataStart) {
    if (L.price.show && b.closeSqrt && S.pool) {
      html += `<div class="rw"><span>price</span><b>${fmtPrice(priceFromSqrt(b.closeSqrt, S.pool.decimals0, S.pool.decimals1))}</b></div>`;
    }
    html += `<div class="rw"><span>vol</span><b>${fmtUSD(b.volume)}</b><span>/ ${S.tier}</span></div>`;
    html += `<div class="rw"><span>swaps</span><b>${b.swaps}</b></div>`;
  } else if (t >= S.now) {
    html += `<div class="rw"><span>future</span></div>`;
  }
  el.innerHTML = html;
}

function updKPIs() {
  const eps = DATA.positions;
  const closed = eps.filter((e) => !e.isOpen);
  $("kEp").textContent = String(eps.length);
  $("kOpen").textContent = String(DATA.openCount);
  ($("kOpen")).className = "v" + (DATA.openCount ? " cool" : "");
  const notional = eps.reduce((s, e) => s + (e.notionalOpenUsd ?? 0), 0);
  const fees = closed.reduce((s, e) => s + (e.feesUsd ?? 0), 0);
  $("kNot").textContent = eps.length ? fmtUSD(notional) : "—";
  $("kFee").textContent = closed.length ? fmtUSD(fees) : "—";
  const spikes = closed.map((e) => e.spikeRatio).filter((v): v is number => v != null);
  $("kSpike").textContent = spikes.length ? "×" + Math.max(...spikes).toFixed(1) : "—";
  const ds = eps.map((e) => e.elapsed ?? 0).sort((a, b) => a - b);
  $("kLife").textContent = ds.length ? fmtDur(ds[Math.floor(ds.length / 2)]) : "—";
  const tally: Record<string, number> = {};
  for (const e of eps) tally[e.owner] = (tally[e.owner] ?? 0) + (e.notionalOpenUsd ?? 0);
  const top = Object.entries(tally).sort((a, b) => b[1] - a[1])[0];
  $("kWal").textContent = top ? shortAddr(top[0]) : "—";
  $("kWal").title = top ? top[0] : "";
  $("kVol").textContent = fmtUSD(DATA.totalVol);
  $("kTier").textContent = S.tier;
}

/* ----------------------------------------------------------------- ledgers */
function renderLedgers() {
  const lp = $("lpBody"), sw = $("swBody");
  lp.innerHTML = DATA.lpEvents.map((r) => {
    const tag = r.action === "MINT" || r.action === "INCREASE" ? "t-mint"
      : r.action === "BURN" || r.action === "DECREASE" ? "t-burn" : "t-coll";
    const positive = r.action === "MINT" || r.action === "INCREASE" || r.action === "COLLECT";
    return `<tr class="clickable" data-ep="${r.episodeId ?? ""}">
      <td class="dim">${tsHMS(r.ts)}</td>
      <td><span class="tag ${tag}">${esc(r.action)}</span></td>
      <td>${shortAddr(r.owner)}</td>
      <td class="dim">${esc(r.pair)}</td>
      <td class="r" style="color:${positive ? "var(--kelp)" : "var(--ember)"}">${positive ? "+" : "−"}${fmtUSD(r.valueUsd ?? 0)}</td>
      <td class="r dim">${r.tickSpacing ? Math.round((r.tickUpper - r.tickLower) / r.tickSpacing) + "× " + r.tickSpacing : "—"}</td>
      <td class="dim">${r.block.toLocaleString("en-US")}</td></tr>`;
  }).join("");
  sw.innerHTML = DATA.swaps.map((r) => `<tr>
      <td class="dim">${tsHMS(r.ts)}</td>
      <td class="dim">${esc(r.pair)}</td>
      <td><span class="tag ${r.side === "BUY" ? "t-buy" : "t-sell"}">${r.side}</span></td>
      <td class="r">${fmtUSD(r.amountUsd)}</td>
      <td class="r dim">${r.price != null ? fmtPrice(r.price) : "—"}</td>
      <td>${shortAddr(r.trader)}</td>
      <td class="dim">${r.block.toLocaleString("en-US")}</td></tr>`).join("");
  $("lpCnt").textContent = DATA.lpEvents.length + " rows";
  $("swCnt").textContent = DATA.swaps.length + " rows";
}
$("lpBody").addEventListener("click", (ev) => {
  const tr = (ev.target as HTMLElement).closest<HTMLElement>("tr[data-ep]");
  const id = tr?.dataset.ep;
  if (id) void openPosition(Number(id));
});

/* -------------------------------------------------------------- pool rail */
function spark(pts: number[]) {
  const mx = Math.max(1, ...pts), w = 56, h = 15;
  const d = pts.map((v, i) => (i / Math.max(1, pts.length - 1) * w).toFixed(1) + "," + (h - 1 - (v / mx) * (h - 2)).toFixed(1)).join(" ");
  return `<svg class="spk" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true"><polyline points="${d}"/></svg>`;
}
const sparkCache = new Map<string, number[]>();

function renderRail() {
  const qv = ($("poolSearch") as HTMLInputElement).value.trim().toLowerCase();
  const totalVol = S.pools.reduce((s, p) => s + p.volume24hUsd, 0);
  const totalOpen = S.pools.reduce((s, p) => s + p.openPositions, 0);
  let html = `<button class="poolitem" data-pool="all" aria-pressed="${S.allPools}">
      <span class="pi-top"><span class="pi-pair">All pools</span></span>
      <span class="pi-bot"><span class="pi-vol">${fmtUSD(totalVol)}</span>
      <span class="pi-vol" style="min-width:0">${S.pools.length} pools</span>
      <span class="pi-live${totalOpen ? "" : " zero"}">${totalOpen}</span></span></button>`;
  for (const p of S.pools) {
    if (qv && !(p.pair + " " + p.feeLabel).toLowerCase().includes(qv)) continue;
    const sel = !S.allPools && S.pool?.address === p.address;
    html += `<button class="poolitem" data-pool="${p.address}" aria-pressed="${sel}">
      <span class="pi-top"><span class="pi-pair">${esc(p.pair)}</span><span class="pi-fee">${esc(p.feeLabel)}</span></span>
      <span class="pi-bot"><span class="pi-vol">${fmtUSD(p.volume24hUsd)}</span>
      ${spark(sparkCache.get(p.address) ?? [0])}
      <span class="pi-live${p.openPositions ? "" : " zero"}">${p.openPositions}</span></span></button>`;
  }
  $("poolList").innerHTML = html;
}
$("poolList").addEventListener("click", (ev) => {
  const b = (ev.target as HTMLElement).closest<HTMLElement>(".poolitem");
  if (!b?.dataset.pool) return;
  const v = b.dataset.pool;
  S.allPools = v === "all";
  if (!S.allPools) S.pool = S.pools.find((p) => p.address === v) ?? S.pool;
  renderRail(); updHeader(); layout(); scheduleFetch(true);
});
($("poolSearch") as HTMLInputElement).addEventListener("input", renderRail);

function updHeader() {
  const p = S.pool;
  $("poolTitle").textContent = S.allPools ? "All pools" : (p?.pair ?? "—");
  $("poolFee").textContent = S.allPools ? S.pools.length + " pools" : (p?.feeLabel ?? "—");
  $("poolAddr").textContent = S.allPools ? "DragonSwap CL · Sei" : (p ? p.address.slice(0, 8) + "…" + p.address.slice(-4) : "—");
  if (S.allPools || !p) {
    $("poolPrice").textContent = fmtUSD(S.pools.reduce((s, x) => s + x.volume24hUsd, 0));
    $("poolChg").textContent = "24h volume"; $("poolChg").className = "c";
  } else {
    const price = priceFromSqrt(p.sqrtPriceX96, p.decimals0, p.decimals1);
    $("poolPrice").textContent = price ? fmtPrice(price) : "—";
    $("poolChg").textContent = `${p.token0} in ${p.token1}`;
    $("poolChg").className = "c";
  }
}

/* ------------------------------------------------------------------ drawer */
function openDrawer() { $("drawer").classList.add("on"); $("scrim").classList.add("on"); }
function closeDrawer() { $("drawer").classList.remove("on"); $("scrim").classList.remove("on"); }
$("dClose").addEventListener("click", closeDrawer);
$("scrim").addEventListener("click", closeDrawer);

async function openPosition(id: number) {
  const d = await get<PositionDetail>(`/v1/positions/${id}`);
  const e = d.position;
  const live = e.isOpen;
  const kl = classOf(e.klass);
  $("dTag").className = "tag " + (live ? "t-live" : kl.cls);
  $("dTag").textContent = live ? "LIVE" : kl.lbl;
  $("dTitle").textContent = `${shortAddr(e.owner)} · ${e.pair}`;
  $("dSub").textContent = `${e.pair} ${e.feeLabel} · ${tsFull(e.openedTs)} · ${live ? "open " + fmtDur(S.now - e.openedTs) : fmtDur(e.durationS)}`;

  const m = (k: string, v: string, n?: string, c?: string) =>
    `<div class="mcell"><span class="k">${k}</span><span class="v${c ? " " + c : ""}">${v}</span>${n ? `<span class="n">${n}</span>` : ""}</div>`;
  let h = "";
  if (live) {
    h += `<div class="dsec"><div class="note hot"><b>Position is still open.</b> The bar keeps drawing right as blocks are mined. Numbers below are running totals.</div></div>`;
  }
  h += `<div class="dsec"><h4>Position</h4><div class="mgrid">
    ${m("Minted", tsHMS(e.openedTs), "blk " + e.openedBlock.toLocaleString("en-US"))}
    ${live ? m("Burned", "— still open", "blk —") : m("Burned", tsHMS(e.closedTs ?? S.now), "blk " + (e.closedBlock ?? 0).toLocaleString("en-US"))}
    ${m(live ? "Open for" : "Held for", fmtDur(live ? S.now - e.openedTs : e.durationS), "gap ≤ " + gapLabel(S.gapS), "hot")}
    ${m("Tick range", `${e.tickLower} → ${e.tickUpper}`, (e.widthRatio ?? 0).toFixed(0) + "× tickSpacing")}
  </div></div>`;
  h += `<div class="dsec"><h4>Capital &amp; capture</h4><div class="mgrid">
    ${m("Notional at open", fmtUSD(e.notionalOpenUsd))}
    ${live ? m("Still deployed", fmtUSD(e.notionalOpenUsd), "not withdrawn") : m("Returned at close", fmtUSD(e.notionalCloseUsd))}
    ${m("Fees", fmtUSD(e.feesUsd),
        e.feesExact ? "exact — Collect − Burn" : live ? "estimated — running" : "estimated — pro-rata", "cool")}
    ${m("Fee capture share", ((e.feeCaptureShare ?? 0) * 100).toFixed(1) + "%", "of pool fees in window")}
    ${m("Dominance", "×" + (e.dominance ?? 0).toFixed(2), "vs pool active liquidity")}
    ${m("Re-mint ratio", e.remintRatio == null ? "pending" : ((e.remintRatio * 100).toFixed(0) + "%"), e.remintRatio == null ? "look-forward window open" : (e.remintRatio >= .7 ? "→ REBALANCE" : "capital left"))}
  </div></div>`;
  h += `<div class="dsec"><h4>Window activity</h4><div class="mgrid">
    ${m("Window volume", fmtUSD(e.windowVolumeUsd))}
    ${m("In-range volume", fmtUSD(e.inRangeVolumeUsd), e.windowVolumeUsd && e.inRangeVolumeUsd != null
      ? ((e.inRangeVolumeUsd / e.windowVolumeUsd) * 100).toFixed(0) + "% of window" : undefined)}
    ${m("Spike ratio", e.spikeRatio == null ? "n/a" : "×" + e.spikeRatio.toFixed(1), e.spikeRatio == null ? "under 1h of baseline history" : "vs trailing baseline", "hot")}
    ${m("Swaps", String(e.swapCount ?? 0),
        (e.counterparties ?? 0) + " distinct counterparties" + (live ? " · live" : ""))}
  </div></div>`;
  if (d.counterparties.length) {
    h += `<div class="dsec"><h4>Top counterparties</h4>` +
      d.counterparties.map((c) => `<div class="cpline"><span class="a">${shortAddr(c.address)}</span><span class="b">${fmtUSD(c.usd)} · ${c.swaps}</span></div>`).join("") +
      `</div>`;
  }
  /**
   * Every swap that fell inside this position's (block, log_index) window — the same window the
   * engine counts. `inRange` marks the ones whose tick path actually crossed the position's range,
   * which are the only ones it could earn on; the rest happened in the pool while the position was
   * open but out of range.
   */
  if (d.swaps.length) {
    const inR = d.swaps.filter((sw) => sw.inRange).length;
    h += `<div class="dsec"><h4>Swaps in window` +
      `<span class="dsub">${d.swaps.length} shown · ${inR} in range` +
      `${d.swapsTruncated ? " · capped at 300" : ""}</span></h4>` +
      d.swaps.map((sw) => `<div class="swline${sw.inRange ? "" : " out"}">` +
        `<span class="a"><span class="sd ${sw.side === "BUY" ? "buy" : "sell"}">${esc(sw.side)}</span>` +
        ` ${tsHMS(sw.ts)} · ${shortAddr(sw.trader)}</span>` +
        `<span class="b">${fmtUSD(sw.amountUsd)}${sw.inRange ? "" : " · out of range"}</span></div>`).join("") +
      `</div>`;
  }

  if (d.events.length) {
    h += `<div class="dsec"><h4>Transactions</h4>` +
      d.events.map((v) => `<div class="linkrow"><span>${v.action.toLowerCase()} · ${tsHMS(v.ts)}</span><span>${v.tx.slice(0, 12)}…</span></div>`).join("") +
      `</div>`;
  }
  h += `<div class="dsec"><h4>Wallet</h4><button class="walletbtn" id="walBtn">${e.owner} →</button></div>`;
  $("dBody").innerHTML = h;
  $("walBtn").addEventListener("click", () => { void openWallet(e.owner); });
  openDrawer();
}

async function openWallet(addr: string) {
  const d = await get<WalletDetail>(`/v1/wallets/${addr}`);
  $("dTag").className = "tag t-pass"; $("dTag").textContent = "WALLET";
  $("dTitle").textContent = shortAddr(addr);
  $("dSub").textContent = addr;
  const m = (k: string, v: string, n?: string, c?: string) =>
    `<div class="mcell"><span class="k">${k}</span><span class="v${c ? " " + c : ""}">${v}</span>${n ? `<span class="n">${n}</span>` : ""}</div>`;
  let h = `<div class="dsec"><h4>All time</h4><div class="mgrid">
    ${m("Positions", String(d.episodes))}
    ${m("Notional cycled", fmtUSD(d.notionalUsd))}
    ${m("Fees captured", fmtUSD(d.feesUsd), undefined, "cool")}
    ${m("Median lifetime", fmtDur(d.medianDurationS))}
  </div></div><div class="dsec"><h4>Positions</h4>`;
  for (const p of d.positions.slice(0, 40)) {
    const kl = classOf(p.klass);
    h += `<div class="cpline"><span class="a"><span class="tag ${p.isOpen ? "t-live" : kl.cls}">${p.isOpen ? "OPEN" : kl.lbl}</span> ${esc(p.pair)}</span>
          <span class="b">${fmtUSD(p.notionalOpenUsd)} · ${fmtDur(p.durationS ?? (S.now - p.openedTs))}</span></div>`;
  }
  if (!d.positions.length) h += `<div class="note">No positions recorded for this wallet yet.</div>`;
  $("dBody").innerHTML = h + `</div>`;
  openDrawer();
}

/* ------------------------------------------------------------ interaction */
let dragging = false, lastX = 0, moved = false;
cv.addEventListener("pointerdown", (e) => { dragging = true; moved = false; lastX = e.clientX; cv.setPointerCapture(e.pointerId); cv.classList.add("grabbing"); });
cv.addEventListener("pointermove", (e) => {
  const r = cv.getBoundingClientRect();
  S.mouse = { x: e.clientX - r.left, y: e.clientY - r.top };
  if (dragging) {
    const dx = e.clientX - lastX; lastX = e.clientX;
    if (dx) moved = true;
    S.viewStart -= dx / L.plotW * S.viewSpan;
    checkFollow(); draw(); updLegend(); scheduleFetch();
  } else {
    const prev = S.hoverEp;
    S.hoverEp = hitTest(S.mouse.x, S.mouse.y);
    updTip();
    if (prev !== S.hoverEp) draw();
    updLegend();
  }
});
window.addEventListener("pointerup", () => { dragging = false; cv.classList.remove("grabbing"); });
cv.addEventListener("pointerleave", () => { S.mouse = null; S.hoverEp = null; ($("tip")).style.display = "none"; draw(); updLegend(); });
cv.addEventListener("click", () => { if (!moved && S.hoverEp) void openPosition(S.hoverEp.id); });
cv.addEventListener("wheel", (e) => {
  e.preventDefault();
  const r = cv.getBoundingClientRect();
  const anchor = tOf(e.clientX - r.left);
  const k = Math.exp(-e.deltaY * 0.0016);
  const ns = clamp(S.viewSpan / k, 20, 90 * 86400);
  S.viewStart = anchor - (anchor - S.viewStart) * (ns / S.viewSpan);
  S.viewSpan = ns;
  checkFollow(); draw(); updLegend(); scheduleFetch();
}, { passive: false });

function hitTest(x: number, y: number): Position | null {
  const LN = L.lane;
  if (y < LN.y || y > LN.y + LN.h) return null;
  const { laneH, gap } = laneMetrics();
  const lane = Math.floor((y - LN.y - LANE_TOP) / (laneH + gap));
  for (const e of DATA.positions) {
    if (e.lane !== lane) continue;
    const x1 = xOf(e.openedTs), x2 = Math.max(x1 + 3, xOf(endOf(e)));
    if (x >= x1 - 2 && x <= x2 + 2) return e;
  }
  return null;
}

function updTip() {
  const tip = $("tip"), e = S.hoverEp;
  if (!e || !S.mouse) { tip.style.display = "none"; return; }
  const kl = classOf(e.klass);
  const head = e.isOpen
    ? `<span class="tag ${e.expired ? "t-pass" : "t-live"}">${e.expired ? "PAST GAP" : "LIVE"}</span>`
    : `<span class="tag ${kl.cls}">${kl.lbl}</span>`;
  tip.innerHTML =
    `<div class="th">${head}<span>${shortAddr(e.owner)}</span></div>` +
    `<div class="tr"><span>pool</span><b>${esc(e.pair)} ${esc(e.feeLabel)}</b></div>` +
    `<div class="tr"><span>${e.isOpen ? "open for" : "held"}</span><b>${fmtDur(e.elapsed)}</b></div>` +
    (e.isOpen && !e.expired ? `<div class="tr"><span>gap left</span><b>${fmtDur(Math.max(0, S.gapS - (e.elapsed ?? 0)))}</b></div>` : "") +
    `<div class="tr"><span>notional</span><b>${fmtUSD(e.notionalOpenUsd)}</b></div>` +
    `<div class="tr"><span>window vol</span><b>${fmtUSD(e.windowVolumeUsd)}</b></div>` +
    `<div class="tr"><span>in-range vol</span><b>${fmtUSD(e.inRangeVolumeUsd)}</b></div>` +
    `<div class="tr"><span>swaps</span><b>${e.swapCount ?? 0} · ${e.counterparties ?? 0} cp</b></div>` +
    `<div class="tr"><span>spike</span><b>${e.spikeRatio == null ? "n/a" : "×" + e.spikeRatio.toFixed(1)}</b></div>` +
    `<div class="tr"><span>fees</span><b>${fmtUSD(e.feesUsd)}${e.feesExact ? " exact" : ""}</b></div>`;
  tip.style.display = "block";
  const r = $("chartwrap").getBoundingClientRect();
  let lx = S.mouse.x + 14, ly = S.mouse.y + 14;
  if (lx + tip.offsetWidth > r.width - 8) lx = S.mouse.x - tip.offsetWidth - 14;
  if (ly + tip.offsetHeight > r.height - 8) ly = Math.max(8, S.mouse.y - tip.offsetHeight - 14);
  tip.style.left = lx + "px"; tip.style.top = ly + "px";
}

function checkFollow() {
  const was = S.follow;
  S.follow = S.viewStart + S.viewSpan >= S.now - S.viewSpan * 0.03;
  if (was !== S.follow) $("followBtn").setAttribute("aria-pressed", String(S.follow));
}

window.addEventListener("keydown", (e) => {
  const tag = (e.target as HTMLElement).tagName;
  if (tag === "INPUT" || tag === "SELECT") return;
  if (e.key === "Escape") { closeDrawer(); return; }
  let handled = true;
  if (e.key === "ArrowLeft") S.viewStart -= S.viewSpan * 0.15;
  else if (e.key === "ArrowRight") S.viewStart += S.viewSpan * 0.15;
  else if (e.key === "+" || e.key === "=") { const a = S.viewStart + S.viewSpan / 2; S.viewSpan = clamp(S.viewSpan / 1.4, 20, 90 * 86400); S.viewStart = a - S.viewSpan / 2; }
  else if (e.key === "-" || e.key === "_") { const a = S.viewStart + S.viewSpan / 2; S.viewSpan = clamp(S.viewSpan * 1.4, 20, 90 * 86400); S.viewStart = a - S.viewSpan / 2; }
  else handled = false;
  if (handled) { e.preventDefault(); checkFollow(); draw(); updLegend(); scheduleFetch(); }
});

/* -------------------------------------------------------------- controls */
const GAP_MIN = Math.log(1), GAP_MAX = Math.log(21600);
const gapRange = $("gapRange") as HTMLInputElement;
function applyGap(g: number, fromSlider = false) {
  S.gapS = clamp(g, 1, 21600);
  if (!fromSlider) gapRange.value = String(Math.round((Math.log(S.gapS) - GAP_MIN) / (GAP_MAX - GAP_MIN) * 100));
  $("gapVal").textContent = gapLabel(S.gapS);
  document.querySelectorAll("[data-gap]").forEach((b) => { b.setAttribute("aria-pressed", String(Number((b as HTMLElement).dataset.gap) === S.gapS)); });
  scheduleFetch();
}
gapRange.addEventListener("input", () => { applyGap(Math.round(Math.exp(GAP_MIN + (GAP_MAX - GAP_MIN) * (Number(gapRange.value) / 100))), true); });
document.querySelectorAll("[data-gap]").forEach((b) => { b.addEventListener("click", () => { applyGap(Number((b as HTMLElement).dataset.gap)); }); });
$("spikeMin").addEventListener("input", (e) => { S.spikeMin = Number((e.target as HTMLInputElement).value) || 0; scheduleFetch(); });
$("notMin").addEventListener("input", (e) => { S.notMin = Number((e.target as HTMLInputElement).value) || 0; scheduleFetch(); });
$("classChips").addEventListener("click", (ev) => {
  const b = (ev.target as HTMLElement).closest<HTMLElement>(".chip");
  if (!b?.dataset.k) return;
  const k = b.dataset.k, on = b.getAttribute("aria-pressed") === "true";
  b.setAttribute("aria-pressed", String(!on));
  if (k === "__OPEN") S.showOpen = !on;
  else if (on) S.classes.delete(k); else S.classes.add(k);
  scheduleFetch(true);
});
document.querySelectorAll("[data-span]").forEach((b) => { b.addEventListener("click", () => {
  const s = Number((b as HTMLElement).dataset.span);
  S.viewSpan = s; S.viewStart = S.now + s * 0.05 - s;
  S.follow = true; $("followBtn").setAttribute("aria-pressed", "true");
  document.querySelectorAll("[data-span]").forEach((x) => { x.setAttribute("aria-pressed", String(x === b)); });
  layout(); scheduleFetch(true);
}); });
$("jumpBtn").addEventListener("click", () => {
  const v = ($("jumpTo") as HTMLInputElement).value; if (!v) return;
  const t = Math.floor(new Date(v + "Z").getTime() / 1000);
  if (!isFinite(t)) return;
  S.viewStart = t - S.viewSpan / 2; S.follow = false;
  $("followBtn").setAttribute("aria-pressed", "false");
  scheduleFetch(true);
});
$("liveBtn").addEventListener("click", () => {
  S.live = !S.live;
  $("liveBtn").setAttribute("aria-pressed", String(S.live));
  $("liveBtn").textContent = S.live ? "■ live" : "▶ paused";
  $("connDot").classList.toggle("pulse", S.live);
  $("connTxt").textContent = S.live ? "stream live" : "stream paused";
});
$("followBtn").addEventListener("click", () => {
  S.follow = !S.follow;
  $("followBtn").setAttribute("aria-pressed", String(S.follow));
  if (S.follow) { S.viewStart = S.now + S.viewSpan * 0.05 - S.viewSpan; scheduleFetch(true); }
});

/* ------------------------------------------------------------------ stream */
function connectStream() {
  const es = new EventSource("/v1/stream");
  es.addEventListener("head", (ev: MessageEvent<string>) => {
    const d = JSON.parse(ev.data);
    if (d.watermark) headBlock = d.watermark;
    S.now = d.now;
    $("headBlk").textContent = headBlock ? headBlock.toLocaleString("en-US") : "—";
    $("clockTxt").textContent = tsHMS(S.now) + " UTC";
    $("connDot").classList.remove("warn");
    $("connTxt").textContent = S.live ? "stream live" : "stream paused";
  });
  es.addEventListener("swaps", (ev: MessageEvent<string>) => {
    if (!S.live) return;
    const incoming: Swap[] = JSON.parse(ev.data);
    const relevant = S.allPools ? incoming : incoming.filter((s) => s.pool === S.pool?.address);
    if (!relevant.length) return;
    const known = new Set(DATA.swaps.map((s) => s.tx + s.ts));
    const fresh = relevant.filter((s) => !known.has(s.tx + s.ts));
    if (!fresh.length) return;
    DATA.swaps = [...fresh.reverse(), ...DATA.swaps].slice(0, 150);
    renderLedgers();
    const tb = $("swBody");
    for (let i = 0; i < fresh.length && i < tb.children.length; i++) tb.children[i]?.classList.add("flash");
  });
  es.addEventListener("positions", () => { if (S.live) scheduleFetch(); });
  es.onerror = () => {
    $("connDot").classList.add("warn");
    $("connTxt").textContent = "reconnecting…";
  };
}

/* -------------------------------------------------------------------- loop */
let lastFrame = performance.now();
function frame() {
  const t = performance.now();
  const dt = Math.min(0.3, (t - lastFrame) / 1000); lastFrame = t;
  if (S.live) {
    S.now += dt;
    if (S.follow) S.viewStart = S.now + S.viewSpan * 0.05 - S.viewSpan;
    for (const e of DATA.positions) if (e.isOpen) { e.elapsed = S.now - e.openedTs; e.expired = e.elapsed > S.gapS; }
    draw();
  }
  requestAnimationFrame(frame);
}

async function pollHealth() {
  try {
    const h = await get<Health>("/v1/health");
    if (h.dataStartTs) S.dataStart = h.dataStartTs;
    if (h.watermark) headBlock = h.watermark;
    $("lagTxt").textContent = h.lagBlocks != null ? h.lagBlocks + " blk" : "—";
    $("headBlk").textContent = headBlock ? headBlock.toLocaleString("en-US") : "—";
  } catch { /* api down; the stream reports it */ }
}

async function refreshPools() {
  try {
    S.pools = await get<Pool[]>("/v1/pools");
    if (!S.pool && S.pools.length) S.pool = S.pools[0] ?? null;
    else if (S.pool) { const cur = S.pool; S.pool = S.pools.find((p) => p.address === cur.address) ?? cur; }
    for (const p of S.pools) {
      const s = await get<{ buckets: Bucket[] }>(`/v1/series?from=${Math.floor(S.now - 6 * 3600)}&to=${Math.floor(S.now)}&step=1350&pool=${p.address}`);
      sparkCache.set(p.address, s.buckets.map((b) => b.volume));
    }
    renderRail(); updHeader();
  } catch (e) { console.error("pools", e); }
}

async function boot() {
  readColors();
  const d = new Date((Date.now() - 3600_000));
  ($("jumpTo") as HTMLInputElement).value =
    d.getUTCFullYear() + "-" + pad2(d.getUTCMonth() + 1) + "-" + pad2(d.getUTCDate()) + "T" + pad2(d.getUTCHours()) + ":" + pad2(d.getUTCMinutes());
  document.querySelector('[data-span="3600"]')?.setAttribute("aria-pressed", "true");
  ($("spikeMin") as HTMLInputElement).value = "0";
  ($("notMin") as HTMLInputElement).value = "0";

  await pollHealth();
  S.viewSpan = 3600;
  S.viewStart = S.now + S.viewSpan * 0.05 - S.viewSpan;
  applyGap(S.gapS);
  await refreshPools();
  resize();
  await fetchAll();
  connectStream();
  requestAnimationFrame(frame);
  setInterval(() => { void pollHealth(); }, 4000);
  setInterval(() => { void refreshPools(); }, 30_000);
  setInterval(() => { if (S.live) scheduleFetch(); }, 5000);
  setTimeout(() => { $("hint").classList.add("gone"); }, 9000);
  window.addEventListener("resize", () => { resize(); scheduleFetch(); });
}

void boot();
