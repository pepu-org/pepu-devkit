import { concatHex, encodePacked, getAddress } from "viem";
import type { Address, Hex } from "viem";

import { PEPUSWAP_FEE_TIERS } from "./addresses.js";

/** A path through V3 pools: `tokens.length === fees.length + 1`. */
export interface V3Route {
  tokens: readonly Address[];
  fees: readonly number[];
}

export function routeHops(route: V3Route): number {
  return route.fees.length;
}

/** Packed `token(20) fee(3) token(20) ...` path for exact-input calls (and the quoter). */
export function encodePath(route: V3Route): Hex {
  if (route.tokens.length < 2 || route.tokens.length !== route.fees.length + 1) {
    throw new RangeError("A route needs n tokens and n-1 fees.");
  }
  const parts: Hex[] = [];
  route.tokens.forEach((t, i) => {
    parts.push(encodePacked(["address"], [t]));
    const fee = route.fees[i];
    if (fee !== undefined) parts.push(encodePacked(["uint24"], [fee]));
  });
  return concatHex(parts);
}

/** Path for exact-output calls: the same route, reversed (tokenOut first). */
export function encodePathReversed(route: V3Route): Hex {
  return encodePath({ tokens: [...route.tokens].reverse(), fees: [...route.fees].reverse() });
}

/** Inverse of {@link encodePath}. */
export function decodePath(path: Hex): V3Route {
  const hex = path.slice(2);
  const tokens: Address[] = [];
  const fees: number[] = [];
  let i = 0;
  while (i + 40 <= hex.length) {
    tokens.push(getAddress(`0x${hex.slice(i, i + 40)}`));
    i += 40;
    if (i + 6 <= hex.length) {
      fees.push(parseInt(hex.slice(i, i + 6), 16));
      i += 6;
    }
  }
  return { tokens, fees };
}

export interface CandidateRouteOptions {
  tokenIn: Address;
  tokenOut: Address;
  /** Hop connectors, usually WPEPU, USDC and USDT. */
  connectors: readonly Address[];
  feeTiers?: readonly number[];
  /** 1 or 2 (default 2). */
  maxHops?: 1 | 2;
}

/**
 * Every route to try between two tokens: each fee tier direct, and (up to 2 hops)
 * every fee-tier pair through each connector. Native PEPU must already be
 * mapped to WPEPU by the caller. Two tokens that are equal produce no routes.
 */
export function candidateRoutes(opts: CandidateRouteOptions): V3Route[] {
  const { tokenIn, tokenOut } = opts;
  if (tokenIn.toLowerCase() === tokenOut.toLowerCase()) return [];
  const tiers = opts.feeTiers ?? PEPUSWAP_FEE_TIERS;
  const routes: V3Route[] = tiers.map((fee) => ({ tokens: [tokenIn, tokenOut], fees: [fee] }));
  if ((opts.maxHops ?? 2) < 2) return routes;
  const seen = new Set<string>();
  for (const mid of opts.connectors) {
    const key = mid.toLowerCase();
    if (seen.has(key) || key === tokenIn.toLowerCase() || key === tokenOut.toLowerCase()) continue;
    seen.add(key);
    for (const f1 of tiers) for (const f2 of tiers) routes.push({ tokens: [tokenIn, mid, tokenOut], fees: [f1, f2] });
  }
  return routes;
}

/** `WPEPU -> USDC (0.3%) -> USDT (0.05%)` for display and logs. */
export function describeRoute(route: V3Route, symbolOf: (token: Address) => string): string {
  return route.tokens
    .map((t, i) => {
      const fee = route.fees[i];
      return fee === undefined ? symbolOf(t) : `${symbolOf(t)} (${fee / 10_000}%)`;
    })
    .join(" > ");
}
