import { encodeFunctionData, maxUint128 } from "viem";
import type { Address, Hex, PublicClient } from "viem";

import { positionManagerAbi, v3FactoryAbi, v3PoolAbi } from "./abi.js";
import { pepuswapAddresses } from "./addresses.js";
import type { PepuswapAddresses } from "./addresses.js";
import { getAmountsForLiquidity, getSqrtRatioAtTick } from "./math.js";
import { sortTokens } from "./quote.js";
import { applySlippageDown } from "./quote.js";
import type { PreparedCall } from "./swap.js";

/** Position manager sentinel used by the periphery: `address(0)` as `recipient` means the manager itself. */
const ZERO: Address = "0x0000000000000000000000000000000000000000";

export interface PositionInfo {
  tokenId: bigint;
  token0: Address;
  token1: Address;
  fee: number;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  tokensOwed0: bigint;
  tokensOwed1: bigint;
}

export interface PositionState extends PositionInfo {
  pool: Address | undefined;
  /** Current pool tick, when the pool exists. */
  currentTick: number | undefined;
  sqrtPriceX96: bigint | undefined;
  inRange: boolean;
  /** Principal currently held (zero when the pool is missing). */
  amount0: bigint;
  amount1: bigint;
  /** Uncollected fees plus tokens owed from decreased liquidity, as the manager would pay out now. */
  uncollected0: bigint;
  uncollected1: bigint;
}

type PositionsClient = Pick<PublicClient, "readContract" | "multicall" | "simulateContract">;

/** Token ids owned by `owner` (the manager is ERC-721 enumerable). */
export async function listPositionIds(p: { client: PositionsClient; owner: Address; addresses?: PepuswapAddresses }): Promise<bigint[]> {
  const a = p.addresses ?? pepuswapAddresses;
  const count = await p.client.readContract({ address: a.positionManager, abi: positionManagerAbi, functionName: "balanceOf", args: [p.owner] });
  if (count === 0n) return [];
  const ids = await p.client.multicall({
    allowFailure: false,
    contracts: Array.from({ length: Number(count) }, (_, i) => ({ address: a.positionManager, abi: positionManagerAbi, functionName: "tokenOfOwnerByIndex", args: [p.owner, BigInt(i)] }) as const),
  });
  return ids as bigint[];
}

/**
 * Full state of the owner's positions: range status, held amounts and
 * uncollected fees. Fees come from a simulated `collect` as the owner, which is
 * exactly what `collect` would pay out (`eth_call`, nothing is sent).
 */
export async function readPositions(p: { client: PositionsClient; owner: Address; tokenIds?: readonly bigint[]; addresses?: PepuswapAddresses }): Promise<PositionState[]> {
  const a = p.addresses ?? pepuswapAddresses;
  const ids = p.tokenIds ?? (await listPositionIds(p));
  if (ids.length === 0) return [];
  const rows = await p.client.multicall({
    allowFailure: false,
    contracts: ids.map((id) => ({ address: a.positionManager, abi: positionManagerAbi, functionName: "positions", args: [id] }) as const),
  });
  const infos: PositionInfo[] = rows.map((r, i) => ({
    tokenId: ids[i] as bigint,
    token0: r[2],
    token1: r[3],
    fee: r[4],
    tickLower: r[5],
    tickUpper: r[6],
    liquidity: r[7],
    tokensOwed0: r[10],
    tokensOwed1: r[11],
  }));
  const poolAddrs = await p.client.multicall({
    allowFailure: false,
    contracts: infos.map((x) => ({ address: a.factory, abi: v3FactoryAbi, functionName: "getPool", args: [x.token0, x.token1, x.fee] }) as const),
  });
  const slots = await p.client.multicall({
    allowFailure: true,
    contracts: poolAddrs.map((pool) => ({ address: pool, abi: v3PoolAbi, functionName: "slot0" }) as const),
  });
  return Promise.all(
    infos.map(async (info, i) => {
      const pool = poolAddrs[i] as Address;
      const slot = slots[i];
      const ok = slot !== undefined && slot.status === "success" ? slot.result : undefined;
      const exists = pool.toLowerCase() !== ZERO && ok !== undefined;
      const sqrt = exists ? ok[0] : undefined;
      const tick = exists ? ok[1] : undefined;
      const amounts = sqrt !== undefined ? getAmountsForLiquidity(sqrt, getSqrtRatioAtTick(info.tickLower), getSqrtRatioAtTick(info.tickUpper), info.liquidity) : { amount0: 0n, amount1: 0n };
      let uncollected0 = info.tokensOwed0;
      let uncollected1 = info.tokensOwed1;
      try {
        const { result } = await p.client.simulateContract({
          address: a.positionManager,
          abi: positionManagerAbi,
          functionName: "collect",
          args: [{ tokenId: info.tokenId, recipient: p.owner, amount0Max: maxUint128, amount1Max: maxUint128 }],
          account: p.owner,
        });
        uncollected0 = result[0];
        uncollected1 = result[1];
      } catch {
        // keep tokensOwed as the lower bound
      }
      return {
        ...info,
        pool: exists ? pool : undefined,
        currentTick: tick,
        sqrtPriceX96: sqrt,
        inRange: tick !== undefined && tick >= info.tickLower && tick < info.tickUpper,
        amount0: amounts.amount0,
        amount1: amounts.amount1,
        uncollected0,
        uncollected1,
      };
    }),
  );
}

/** Max liquidity range tokens that a position manager call can pull, for a native leg the wrapper is WPEPU. */
export interface MintParams {
  tokenA: Address;
  tokenB: Address;
  fee: number;
  tickLower: number;
  tickUpper: number;
  /** Desired amounts for tokenA and tokenB (not for token0/token1). */
  amountADesired: bigint;
  amountBDesired: bigint;
  /** Slippage on the minimum amounts, in bps. */
  slippageBps: number;
  recipient: Address;
  deadline: bigint;
  /** One of the two tokens is WPEPU and the user pays that leg in native PEPU. */
  nativeToken?: Address | undefined;
  positionManager?: Address;
}

function eq(a: Address, b: Address): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function wrapWithNative(call: Hex[], pm: Address, nativeAmount: bigint, refund: boolean): PreparedCall {
  const calls = refund ? [...call, encodeFunctionData({ abi: positionManagerAbi, functionName: "refundETH" })] : call;
  return {
    to: pm,
    data: encodeFunctionData({ abi: positionManagerAbi, functionName: "multicall", args: [calls] }),
    value: nativeAmount,
  };
}

/**
 * Mint a new position. Tokens are sorted internally. With a native leg the
 * call is `multicall([mint, refundETH])` and `value` carries the native amount
 * so unused PEPU is refunded. Create the pool first with
 * {@link buildCreatePool} when it does not exist.
 */
export function buildMint(p: MintParams): PreparedCall {
  const pm = p.positionManager ?? pepuswapAddresses.positionManager;
  if (p.tickLower >= p.tickUpper) throw new RangeError("tickLower must be below tickUpper.");
  const [token0, token1] = sortTokens(p.tokenA, p.tokenB);
  const aIs0 = eq(token0, p.tokenA);
  const amount0Desired = aIs0 ? p.amountADesired : p.amountBDesired;
  const amount1Desired = aIs0 ? p.amountBDesired : p.amountADesired;
  const mint = encodeFunctionData({
    abi: positionManagerAbi,
    functionName: "mint",
    args: [
      {
        token0,
        token1,
        fee: p.fee,
        tickLower: p.tickLower,
        tickUpper: p.tickUpper,
        amount0Desired,
        amount1Desired,
        amount0Min: applySlippageDown(amount0Desired, p.slippageBps),
        amount1Min: applySlippageDown(amount1Desired, p.slippageBps),
        recipient: p.recipient,
        deadline: p.deadline,
      },
    ],
  });
  if (p.nativeToken === undefined) return { to: pm, data: mint, value: 0n };
  const nativeAmount = eq(p.nativeToken, token0) ? amount0Desired : amount1Desired;
  return wrapWithNative([mint], pm, nativeAmount, true);
}

/** `createAndInitializePoolIfNecessary`: initialise a missing pool at `sqrtPriceX96` (tokens are sorted for you; pass the price for the sorted pair). */
export function buildCreatePool(p: { tokenA: Address; tokenB: Address; fee: number; sqrtPriceX96: bigint; positionManager?: Address }): PreparedCall {
  const [token0, token1] = sortTokens(p.tokenA, p.tokenB);
  return {
    to: p.positionManager ?? pepuswapAddresses.positionManager,
    data: encodeFunctionData({ abi: positionManagerAbi, functionName: "createAndInitializePoolIfNecessary", args: [token0, token1, p.fee, p.sqrtPriceX96] }),
    value: 0n,
  };
}

export interface IncreaseParams {
  tokenId: bigint;
  /** Desired amounts of the position's token0 and token1. */
  amount0Desired: bigint;
  amount1Desired: bigint;
  slippageBps: number;
  deadline: bigint;
  /** The position's token0 or token1 that is WPEPU, when the user pays it in native PEPU. */
  nativeToken?: Address | undefined;
  token0?: Address;
  positionManager?: Address;
}

export function buildIncreaseLiquidity(p: IncreaseParams): PreparedCall {
  const pm = p.positionManager ?? pepuswapAddresses.positionManager;
  const inc = encodeFunctionData({
    abi: positionManagerAbi,
    functionName: "increaseLiquidity",
    args: [{ tokenId: p.tokenId, amount0Desired: p.amount0Desired, amount1Desired: p.amount1Desired, amount0Min: applySlippageDown(p.amount0Desired, p.slippageBps), amount1Min: applySlippageDown(p.amount1Desired, p.slippageBps), deadline: p.deadline }],
  });
  if (p.nativeToken === undefined) return { to: pm, data: inc, value: 0n };
  if (p.token0 === undefined) throw new RangeError("token0 is required with a native leg.");
  return wrapWithNative([inc], pm, eq(p.nativeToken, p.token0) ? p.amount0Desired : p.amount1Desired, true);
}

export interface DecreaseParams {
  tokenId: bigint;
  /** Liquidity units to remove (use the position's full `liquidity` to close). */
  liquidity: bigint;
  /** Expected amounts of the removed liquidity; mins are derived from them and `slippageBps`. */
  expectedAmount0: bigint;
  expectedAmount1: bigint;
  slippageBps: number;
  deadline: bigint;
  /** Who receives the tokens and fees. */
  recipient: Address;
  /** Collect everything owed (principal and fees) in the same transaction. Default true. */
  collect?: boolean;
  /** Burn the NFT too (only valid when all liquidity is removed and everything is collected). */
  burn?: boolean;
  /** The position's token0/token1 and which one is WPEPU to pay out as native PEPU. */
  token0?: Address;
  token1?: Address;
  unwrapNative?: boolean;
  positionManager?: Address;
}

/**
 * Remove liquidity, and by default collect principal plus fees in the same
 * `multicall`. When a leg is WPEPU and `unwrapNative` is set, the collect pays
 * the manager and `unwrapWETH9` / `sweepToken` forward native PEPU and the
 * other token to `recipient`.
 */
export function buildDecreaseLiquidity(p: DecreaseParams): PreparedCall {
  const pm = p.positionManager ?? pepuswapAddresses.positionManager;
  const calls: Hex[] = [
    encodeFunctionData({
      abi: positionManagerAbi,
      functionName: "decreaseLiquidity",
      args: [{ tokenId: p.tokenId, liquidity: p.liquidity, amount0Min: applySlippageDown(p.expectedAmount0, p.slippageBps), amount1Min: applySlippageDown(p.expectedAmount1, p.slippageBps), deadline: p.deadline }],
    }),
  ];
  if (p.collect !== false) calls.push(...collectCalls({ tokenId: p.tokenId, recipient: p.recipient, token0: p.token0, token1: p.token1, unwrapNative: p.unwrapNative, pm }));
  if (p.burn === true) calls.push(encodeFunctionData({ abi: positionManagerAbi, functionName: "burn", args: [p.tokenId] }));
  return { to: pm, data: encodeFunctionData({ abi: positionManagerAbi, functionName: "multicall", args: [calls] }), value: 0n };
}

function collectCalls(p: { tokenId: bigint; recipient: Address; token0: Address | undefined; token1: Address | undefined; unwrapNative: boolean | undefined; pm: Address }): Hex[] {
  const wpepu = pepuswapAddresses.wpepu;
  const unwrap = p.unwrapNative === true && p.token0 !== undefined && p.token1 !== undefined && (eq(p.token0, wpepu) || eq(p.token1, wpepu));
  if (!unwrap) {
    return [encodeFunctionData({ abi: positionManagerAbi, functionName: "collect", args: [{ tokenId: p.tokenId, recipient: p.recipient, amount0Max: maxUint128, amount1Max: maxUint128 }] })];
  }
  const other = eq(p.token0 as Address, wpepu) ? (p.token1 as Address) : (p.token0 as Address);
  return [
    // recipient address(0) = the manager itself; the next two calls forward the funds.
    encodeFunctionData({ abi: positionManagerAbi, functionName: "collect", args: [{ tokenId: p.tokenId, recipient: ZERO, amount0Max: maxUint128, amount1Max: maxUint128 }] }),
    encodeFunctionData({ abi: positionManagerAbi, functionName: "unwrapWETH9", args: [0n, p.recipient] }),
    encodeFunctionData({ abi: positionManagerAbi, functionName: "sweepToken", args: [other, 0n, p.recipient] }),
  ];
}

/** Collect all fees and owed tokens of a position. */
export function buildCollect(p: { tokenId: bigint; recipient: Address; token0?: Address; token1?: Address; unwrapNative?: boolean; positionManager?: Address }): PreparedCall {
  const pm = p.positionManager ?? pepuswapAddresses.positionManager;
  const calls = collectCalls({ tokenId: p.tokenId, recipient: p.recipient, token0: p.token0, token1: p.token1, unwrapNative: p.unwrapNative, pm });
  if (calls.length === 1) return { to: pm, data: calls[0] as Hex, value: 0n };
  return { to: pm, data: encodeFunctionData({ abi: positionManagerAbi, functionName: "multicall", args: [calls] }), value: 0n };
}

/** Preset ranges for the new-position form, as fractions around the current price. */
export const RANGE_PRESETS = [
  { id: "narrow", label: "Narrow", lowerPct: -5, upperPct: 5 },
  { id: "common", label: "Common", lowerPct: -20, upperPct: 20 },
  { id: "wide", label: "Wide", lowerPct: -50, upperPct: 100 },
  { id: "full", label: "Full range", lowerPct: null, upperPct: null },
] as const;
