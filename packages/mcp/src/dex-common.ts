/**
 * Token resolution shared by the PepuSwap (Uniswap V3) tools. Pure apart from
 * `readDecimals` (one RPC read). Native PEPU is mapped to WPEPU because the
 * pools only know WPEPU; the router wraps and unwraps.
 */

import { erc20Abi, type Address, type PublicClient } from "viem";
import { fetchPools, pepuswapAddresses, poolKey } from "@pepu-chain/sdk/pepuswap";
import { actionableError } from "./errors.js";
import { toAddress } from "./pumppad-common.js";

export const NATIVE_ALIASES = new Set(["pepu", "native"]);

export interface ResolvedToken {
  /** The token the pools see: WPEPU for native PEPU. */
  address: Address;
  native: boolean;
}

/** "PEPU" / "native" means native PEPU; anything else must be an ERC-20 address. */
export function resolveToken(value: string, label: string): ResolvedToken {
  if (NATIVE_ALIASES.has(value.trim().toLowerCase())) return { address: pepuswapAddresses.wpepu, native: true };
  return { address: toAddress(value, label), native: false };
}

export async function readDecimals(client: PublicClient, token: ResolvedToken, label: string): Promise<number> {
  if (token.native) return 18;
  try {
    return await client.readContract({ address: token.address, abi: erc20Abi, functionName: "decimals" });
  } catch {
    return actionableError(`Could not read decimals() of ${label} ${token.address}.`, "The address is not an ERC-20 contract on PEPU mainnet, or the RPC failed.", "Check the address with pepu_get_token_info.");
  }
}

/** A pool whose active liquidity has a geometric-mean reserve below this many whole tokens is flagged as dust. */
export const DUST_DEPTH_TOKENS = 100;

/** Price impact (percent) at or above which a quote is flagged. */
export const HIGH_IMPACT_PERCENT = 5;

/**
 * Active liquidity L is about sqrt(x * y) in raw units, so L / 10^((d0 + d1) / 2) is the geometric mean of the
 * pool's in-range reserves in whole tokens. A cheap, decimals-aware depth measure that needs no price oracle.
 */
export function poolDepthTokens(liquidity: bigint, decimals0: number, decimals1: number): number {
  if (liquidity <= 0n) return 0;
  return Number(liquidity) / 10 ** ((decimals0 + decimals1) / 2);
}

export function lowLiquidityWarning(poolAddress: string, feePercent: number, depth: number): string | undefined {
  if (depth >= DUST_DEPTH_TOKENS) return undefined;
  return `Pool ${poolAddress} (${feePercent}% tier) has very low liquidity (about ${depth.toPrecision(2)} whole tokens of in-range depth). Prices can be moved or manipulated by a small trade; treat it as unsafe for anything but a dust-sized trade.`;
}

/** Dust-pool and price-impact warnings for the pools along a quoted route. Costs one pool read plus decimals of intermediates. */
export async function routeWarnings(p: {
  client: PublicClient;
  route: { tokens: readonly Address[]; fees: readonly number[] };
  priceImpactPercent: number;
  decimalsByToken: ReadonlyMap<string, number>;
}): Promise<string[]> {
  const out: string[] = [];
  if (p.priceImpactPercent >= HIGH_IMPACT_PERCENT) out.push(`Price impact is ${p.priceImpactPercent}%: this trade moves the pool price a lot. Reduce the size or check pepu_pepuswap_pool_info.`);
  const triples = p.route.fees.map((fee, i) => ({ tokenA: p.route.tokens[i] as Address, tokenB: p.route.tokens[i + 1] as Address, fee }));
  const pools = await fetchPools({ client: p.client, triples });
  for (const t of triples) {
    const pool = pools.get(poolKey(t.tokenA, t.tokenB, t.fee));
    if (!pool) continue;
    const dec = async (a: Address) => p.decimalsByToken.get(a.toLowerCase()) ?? Number(await p.client.readContract({ address: a, abi: erc20Abi, functionName: "decimals" }));
    const [d0, d1] = await Promise.all([dec(pool.token0), dec(pool.token1)]);
    const w = lowLiquidityWarning(pool.address, t.fee / 10_000, poolDepthTokens(pool.liquidity, d0, d1));
    if (w) out.push(w);
  }
  return out;
}
