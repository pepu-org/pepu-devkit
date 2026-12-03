import type { Address, PublicClient } from "viem";

import { quoterV2Abi, v3FactoryAbi, v3PoolAbi } from "./abi.js";
import { PEPUSWAP_FEE_TIERS, pepuswapAddresses, pepuswapConnectors } from "./addresses.js";
import type { PepuswapAddresses } from "./addresses.js";
import { Q96 } from "./math.js";
import { candidateRoutes, encodePath, encodePathReversed } from "./route.js";
import type { V3Route } from "./route.js";

const ZERO = "0x0000000000000000000000000000000000000000";

/** A pool as read from chain: enough to filter routes and estimate price impact. */
export interface PoolSnapshot {
  address: Address;
  token0: Address;
  token1: Address;
  fee: number;
  liquidity: bigint;
  sqrtPriceX96: bigint;
  tick: number;
}

type PoolClient = Pick<PublicClient, "multicall">;
type QuoteClient = Pick<PublicClient, "multicall" | "simulateContract">;

export function sortTokens(a: Address, b: Address): [Address, Address] {
  return a.toLowerCase() < b.toLowerCase() ? [a, b] : [b, a];
}

export function poolKey(a: Address, b: Address, fee: number): string {
  const [t0, t1] = sortTokens(a, b);
  return `${t0.toLowerCase()}:${t1.toLowerCase()}:${fee}`;
}

/** Read the pools for `(tokenA, tokenB, fee)` triples. Missing pools are absent from the map. */
export async function fetchPools(p: {
  client: PoolClient;
  triples: readonly { tokenA: Address; tokenB: Address; fee: number }[];
  addresses?: PepuswapAddresses;
}): Promise<Map<string, PoolSnapshot>> {
  const a = p.addresses ?? pepuswapAddresses;
  const unique = new Map<string, { tokenA: Address; tokenB: Address; fee: number }>();
  for (const t of p.triples) unique.set(poolKey(t.tokenA, t.tokenB, t.fee), t);
  const entries = [...unique.entries()];
  const out = new Map<string, PoolSnapshot>();
  if (entries.length === 0) return out;

  const found = await p.client.multicall({
    allowFailure: true,
    contracts: entries.map(([, t]) => ({ address: a.factory, abi: v3FactoryAbi, functionName: "getPool", args: [t.tokenA, t.tokenB, t.fee] }) as const),
  });
  const live: { key: string; pool: Address; fee: number; tokens: [Address, Address] }[] = [];
  found.forEach((r, i) => {
    const entry = entries[i];
    if (!entry || r.status !== "success") return;
    const pool = r.result as Address;
    if (pool.toLowerCase() === ZERO) return;
    live.push({ key: entry[0], pool, fee: entry[1].fee, tokens: sortTokens(entry[1].tokenA, entry[1].tokenB) });
  });
  if (live.length === 0) return out;

  const state = await p.client.multicall({
    allowFailure: true,
    contracts: live.flatMap((l) => [
      { address: l.pool, abi: v3PoolAbi, functionName: "liquidity" } as const,
      { address: l.pool, abi: v3PoolAbi, functionName: "slot0" } as const,
    ]),
  });
  live.forEach((l, i) => {
    const liq = state[i * 2];
    const slot = state[i * 2 + 1];
    if (!liq || !slot || liq.status !== "success" || slot.status !== "success") return;
    const s = slot.result as readonly [bigint, number, ...unknown[]];
    out.set(l.key, {
      address: l.pool,
      token0: l.tokens[0],
      token1: l.tokens[1],
      fee: l.fee,
      liquidity: liq.result as bigint,
      sqrtPriceX96: s[0],
      tick: s[1],
    });
  });
  return out;
}

export type QuoteMode = "exactIn" | "exactOut";

export interface RouteQuote {
  mode: QuoteMode;
  route: V3Route;
  amountIn: bigint;
  amountOut: bigint;
  /** L2 gas units from the quoter simulation; L1 data cost is not included. */
  gasEstimate: bigint;
  /** Fraction (0.01 = 1%) lost to moving the pools' prices, fees excluded. Never negative. */
  priceImpact: number;
}

/** Price impact of a quoted trade versus the pools' spot prices (fees excluded). */
export function computePriceImpact(p: {
  mode: QuoteMode;
  route: V3Route;
  pools: ReadonlyMap<string, PoolSnapshot>;
  amountIn: bigint;
  amountOut: bigint;
}): number {
  let spot = 1;
  for (let i = 0; i < p.route.fees.length; i++) {
    const from = p.route.tokens[i];
    const to = p.route.tokens[i + 1];
    const fee = p.route.fees[i];
    if (from === undefined || to === undefined || fee === undefined) return 0;
    const pool = p.pools.get(poolKey(from, to, fee));
    if (!pool) return 0;
    const r = Number(pool.sqrtPriceX96) / Number(Q96);
    const raw = r * r;
    const price = from.toLowerCase() === pool.token0.toLowerCase() ? raw : 1 / raw;
    spot *= price;
  }
  if (!Number.isFinite(spot) || spot <= 0) return 0;
  if (p.mode === "exactIn") {
    const ideal = Number(p.amountIn) * spot;
    if (ideal <= 0) return 0;
    return Math.max(0, 1 - Number(p.amountOut) / ideal);
  }
  const ideal = Number(p.amountOut) / spot;
  if (ideal <= 0) return 0;
  return Math.max(0, Number(p.amountIn) / ideal - 1);
}

/** True when the quoter itself reverted (no liquidity, bad pool): a normal "this route does not work". Anything else is transport trouble. */
function isRevert(e: unknown): boolean {
  let cur: unknown = e;
  for (let i = 0; i < 8 && cur; i++) {
    const o = cur as { name?: string; shortMessage?: string; message?: string; cause?: unknown };
    if (o.name === "ContractFunctionRevertedError" || o.name === "ExecutionRevertedError" || /reverted|revert/i.test(String(o.shortMessage ?? ""))) return true;
    cur = o.cause;
  }
  return false;
}

class QuoteTransportError extends Error {
  constructor(readonly original: unknown) {
    super(original instanceof Error ? original.message : String(original));
    this.name = "QuoteTransportError";
  }
}

async function quoteRoute(p: {
  client: Pick<PublicClient, "simulateContract">;
  quoter: Address;
  route: V3Route;
  mode: QuoteMode;
  amount: bigint;
}): Promise<{ amount: bigint; gasEstimate: bigint } | undefined> {
  try {
    if (p.mode === "exactIn") {
      const { result } = await p.client.simulateContract({
        address: p.quoter,
        abi: quoterV2Abi,
        functionName: "quoteExactInput",
        args: [encodePath(p.route), p.amount],
      });
      return { amount: result[0], gasEstimate: result[3] };
    }
    const { result } = await p.client.simulateContract({
      address: p.quoter,
      abi: quoterV2Abi,
      functionName: "quoteExactOutput",
      args: [encodePathReversed(p.route), p.amount],
    });
    return { amount: result[0], gasEstimate: result[3] };
  } catch (e) {
    if (isRevert(e)) return undefined;
    throw new QuoteTransportError(e);
  }
}

export interface BestRouteOptions {
  client: QuoteClient;
  mode: QuoteMode;
  /** WPEPU for native PEPU: the router wraps and unwraps, pools only know WPEPU. */
  tokenIn: Address;
  tokenOut: Address;
  /** Exact input amount (exactIn) or exact output amount (exactOut), in token wei. */
  amount: bigint;
  maxHops?: 1 | 2;
  feeTiers?: readonly number[];
  connectors?: readonly Address[];
  addresses?: PepuswapAddresses;
}

export interface BestRouteResult {
  /** Best quote, or `undefined` when no route has liquidity. */
  best: RouteQuote | undefined;
  /** Every route that quoted, best first. */
  all: RouteQuote[];
  /** Candidate routes whose pools all exist with liquidity (what was actually quoted). */
  routesTried: number;
}

/**
 * Best route across fee tiers and up to two hops through WPEPU / USDC / USDT.
 * Routes through missing or empty pools are dropped before any quoter call,
 * the rest are quoted with QuoterV2 (`eth_call`, nothing is sent).
 */
export async function quoteBestRoute(o: BestRouteOptions): Promise<BestRouteResult> {
  if (o.amount <= 0n) throw new RangeError("amount must be greater than 0.");
  const a = o.addresses ?? pepuswapAddresses;
  const candidates = candidateRoutes({
    tokenIn: o.tokenIn,
    tokenOut: o.tokenOut,
    connectors: o.connectors ?? pepuswapConnectors(a),
    feeTiers: o.feeTiers ?? PEPUSWAP_FEE_TIERS,
    maxHops: o.maxHops ?? 2,
  });
  const triples = candidates.flatMap((r) => r.fees.map((fee, i) => ({ tokenA: r.tokens[i] as Address, tokenB: r.tokens[i + 1] as Address, fee })));
  const pools = await fetchPools({ client: o.client, triples, addresses: a });
  const viable = candidates.filter((r) =>
    r.fees.every((fee, i) => {
      const pool = pools.get(poolKey(r.tokens[i] as Address, r.tokens[i + 1] as Address, fee));
      return pool !== undefined && pool.liquidity > 0n;
    }),
  );
  const settled = await Promise.allSettled(viable.map(async (route) => ({ route, q: await quoteRoute({ client: o.client, quoter: a.quoterV2, route, mode: o.mode, amount: o.amount }) })));
  const quoted = settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  const failed = settled.filter((r): r is PromiseRejectedResult => r.status === "rejected");
  // Quoter reverts only drop a route. If the network failed and nothing quoted, say so instead of reporting "no route".
  if (failed.length > 0 && quoted.every((x) => x.q === undefined)) {
    const reason = failed[0]!.reason;
    throw reason instanceof QuoteTransportError ? (reason.original as Error) : reason;
  }
  const all: RouteQuote[] = [];
  for (const { route, q } of quoted) {
    if (!q || q.amount <= 0n) continue;
    const amountIn = o.mode === "exactIn" ? o.amount : q.amount;
    const amountOut = o.mode === "exactIn" ? q.amount : o.amount;
    all.push({ mode: o.mode, route, amountIn, amountOut, gasEstimate: q.gasEstimate, priceImpact: computePriceImpact({ mode: o.mode, route, pools, amountIn, amountOut }) });
  }
  all.sort((x, y) => {
    if (o.mode === "exactIn") return x.amountOut === y.amountOut ? Number(x.gasEstimate - y.gasEstimate) : x.amountOut > y.amountOut ? -1 : 1;
    return x.amountIn === y.amountIn ? Number(x.gasEstimate - y.gasEstimate) : x.amountIn < y.amountIn ? -1 : 1;
  });
  return { best: all[0], all, routesTried: viable.length };
}

/** `amount` reduced by `slippageBps` (1 bps = 0.01%), rounded down. Use for minimum-out limits. */
export function applySlippageDown(amount: bigint, slippageBps: number): bigint {
  assertBps(slippageBps);
  return (amount * BigInt(10_000 - slippageBps)) / 10_000n;
}

/** `amount` increased by `slippageBps`, rounded up. Use for maximum-in limits. */
export function applySlippageUp(amount: bigint, slippageBps: number): bigint {
  assertBps(slippageBps);
  return (amount * BigInt(10_000 + slippageBps) + 9_999n) / 10_000n;
}

function assertBps(bps: number): void {
  if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) throw new RangeError("slippageBps must be an integer from 0 to 10000.");
}
