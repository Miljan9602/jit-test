import {
  createPublicClient, fallback, http, parseAbi, parseAbiItem,
  toEventSelector, getCreate2Address, keccak256, encodeAbiParameters,
  type Address, type Hex,
} from "viem";
import { defineChain } from "viem";
import { rpcUrls } from "./config.ts";

/* ------------------------------------------------------------------ chain */
export const sei = defineChain({
  id: 1329,
  name: "Sei",
  nativeCurrency: { name: "Sei", symbol: "SEI", decimals: 18 },
  rpcUrls: { default: { http: ["https://sei-evm-rpc.stakeme.pro"] } },
});

/** Measured, not documented. Sei blocks land every ~526ms, not 400ms. */
export const BLOCK_MS = 525.8;

/* -------------------------------------------------------------- contracts */
export const FACTORY: Address = "0x179D9a5592Bc77050796F7be28058c51cA575df4";
export const NPM: Address     = "0xa7FDcBe645d6b2B98639EbacbC347e2B575f6F70";
export const STAKER: Address  = "0x72c0cd98d21ee3263D375437b4FDAC097b596dD6";
export const MULTICALL3: Address = "0xcA11bde05977b3631167028862bE2a173976CA11";

/**
 * DragonSwap's own init code hash — NOT Uniswap's. The real Uniswap V3 is also
 * deployed on Sei and its pools are 99.6% byte-identical, so every pool we index
 * must be admitted by CREATE2 against THIS hash or we silently index a rival DEX.
 */
export const POOL_INIT_CODE_HASH: Hex =
  "0x7eeacb23bdc28add5b4c2a0b30a03d6280208d04ba9baf8f56e87a331cf73590";

export const WSEI: Address   = "0xE30feDd158A2e3b13e9badaeABaFc5516e95e8C7";
export const USDC: Address   = "0xe15fC38F6D8c56aF07bbCBe3BAf5708A2Bf42392";
export const USDC_N: Address = "0x3894085Ef7Ff0f0aeDf52E2A2704928d1Ec074F1";
export const USDT0: Address  = "0x9151434b16b9763660705744891fA906F660EcC5";
export const WETH: Address   = "0x160345fC359604fC6e70E3c5fAcbdE5F7A9342d8";
export const WBTC: Address   = "0x0555E30da8f98308EdB960aa94C0Db47230d2B9c";

/** Pricing whitelist. A token is only priced through a pool with one of these. */
export const REFERENCE_TOKENS: Address[] = [WSEI, USDC, USDC_N, USDT0, WETH, WBTC];
/** Treated as $1 anchors for deriving the SEI price. */
export const STABLES: Address[] = [USDC, USDC_N, USDT0];

/* ------------------------------------------------------------------- abis */
export const POOL_EVENTS = parseAbi([
  "event Initialize(uint160 sqrtPriceX96, int24 tick)",
  "event Mint(address sender, address indexed owner, int24 indexed tickLower, int24 indexed tickUpper, uint128 amount, uint256 amount0, uint256 amount1)",
  "event Burn(address indexed owner, int24 indexed tickLower, int24 indexed tickUpper, uint128 amount, uint256 amount0, uint256 amount1)",
  "event Collect(address indexed owner, address recipient, int24 indexed tickLower, int24 indexed tickUpper, uint128 amount0, uint128 amount1)",
  "event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)",
]);

export const FACTORY_EVENTS = parseAbi([
  "event PoolCreated(address indexed token0, address indexed token1, uint24 indexed fee, int24 tickSpacing, address pool)",
]);

export const NPM_EVENTS = parseAbi([
  "event IncreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
  "event DecreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
  "event Collect(uint256 indexed tokenId, address recipient, uint256 amount0, uint256 amount1)",
  "event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)",
]);

export const STAKER_EVENTS = parseAbi([
  "event DepositTransferred(uint256 indexed tokenId, address indexed oldOwner, address indexed newOwner)",
]);

export const FACTORY_ABI = parseAbi([
  "function getPool(address,address,uint24) view returns (address)",
  "function feeAmountTickSpacing(uint24) view returns (int24)",
]);

export const POOL_ABI = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function liquidity() view returns (uint128)",
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function fee() view returns (uint24)",
  "function tickSpacing() view returns (int24)",
]);

export const NPM_ABI = parseAbi([
  "function positions(uint256) view returns (uint96 nonce, address operator, address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)",
  "function ownerOf(uint256) view returns (address)",
  "function totalSupply() view returns (uint256)",
  "function tokenByIndex(uint256) view returns (uint256)",
]);

export const ERC20_ABI = parseAbi([
  "function symbol() view returns (string)",
  "function name() view returns (string)",
  "function decimals() view returns (uint8)",
]);

/* ----------------------------------------------------------------- topics */
/* parseAbiItem's return is a union over every ABI item kind; toEventSelector wants the event
   member. The signature strings below are all events, so the narrowing is a fact about this
   call site rather than something abitype can infer from a `string`. */
const sel = (sig: string) =>
  toEventSelector(parseAbiItem(sig) as Parameters<typeof toEventSelector>[0]);

export const T = {
  Initialize: sel("event Initialize(uint160 sqrtPriceX96, int24 tick)"),
  Mint: sel("event Mint(address sender, address indexed owner, int24 indexed tickLower, int24 indexed tickUpper, uint128 amount, uint256 amount0, uint256 amount1)"),
  Burn: sel("event Burn(address indexed owner, int24 indexed tickLower, int24 indexed tickUpper, uint128 amount, uint256 amount0, uint256 amount1)"),
  PoolCollect: sel("event Collect(address indexed owner, address recipient, int24 indexed tickLower, int24 indexed tickUpper, uint128 amount0, uint128 amount1)"),
  Swap: sel("event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)"),
  PoolCreated: sel("event PoolCreated(address indexed token0, address indexed token1, uint24 indexed fee, int24 tickSpacing, address pool)"),
  IncreaseLiquidity: sel("event IncreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)"),
  DecreaseLiquidity: sel("event DecreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)"),
  NpmCollect: sel("event Collect(uint256 indexed tokenId, address recipient, uint256 amount0, uint256 amount1)"),
  Transfer: sel("event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)"),
  DepositTransferred: sel("event DepositTransferred(uint256 indexed tokenId, address indexed oldOwner, address indexed newOwner)"),
} as const;

/** Every topic0 we ask the node for, in one filter. */
export const WATCHED_TOPIC0: Hex[] = [
  T.Initialize, T.Mint, T.Burn, T.PoolCollect, T.Swap, T.PoolCreated,
  T.IncreaseLiquidity, T.DecreaseLiquidity, T.NpmCollect, T.Transfer,
  T.DepositTransferred,
];

/* ---------------------------------------------------------------- create2 */
export function computePoolAddress(token0: Address, token1: Address, fee: number): Address {
  const [a, b] = token0.toLowerCase() < token1.toLowerCase() ? [token0, token1] : [token1, token0];
  const salt = keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: "uint24" }],
      [a, b, fee],
    ),
  );
  return getCreate2Address({ from: FACTORY, salt, bytecodeHash: POOL_INIT_CODE_HASH });
}

/* ----------------------------------------------------------------- client */
/**
 * The viem client for CONTRACT READS only — token0/fee/slot0, ownerOf. It deliberately uses viem's
 * `fallback` transport, which is fine here precisely because these are point-in-time questions with
 * no watermark riding on them; anything that advances the watermark goes through the sticky RpcPool
 * in rpc.ts instead (CLAUDE.md 7.2).
 *
 * Endpoints come from the validated config, not from a bare process.env read, so an unset or
 * malformed RPC_PRIMARY fails at boot with a field name rather than producing an empty transport
 * list here.
 */
export function makeClient(primary?: string, secondary?: string) {
  const configured = rpcUrls();
  const urls = (primary ?? secondary)
    ? [primary, secondary].filter(Boolean) as string[]
    : configured;
  return createPublicClient({
    chain: sei,
    transport: fallback(
      urls.map((u) => http(u, { batch: { wait: 12 }, retryCount: 2, timeout: 20_000 })),
      { rank: false },
    ),
    batch: { multicall: { batchSize: 512, wait: 12 } },
  });
}
