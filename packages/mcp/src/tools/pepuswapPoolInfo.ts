/**
 * pepu_pepuswap_pool_info
 *
 * WHAT: Live state of the PepuSwap (Uniswap V3) pools for a token pair at
 * every fee tier: pool address, active liquidity, tick and price, read with
 * `fetchPools` (Factory.getPool plus pool liquidity and slot0). Read-only.
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { PEPUSWAP_FEE_TIERS, fetchPools, poolKey, sqrtPriceX96ToPrice } from "@pepu-chain/sdk/pepuswap";
import { REMOTE_READ } from "../annotations.js";
import { jsonResult } from "../format.js";
import { guardedHandler } from "../rpc-guard.js";
import { getPublicClient } from "../rpc.js";
import { lowLiquidityWarning, poolDepthTokens, readDecimals, resolveToken } from "../dex-common.js";

const inputSchema = {
  tokenA: z.string().describe("One side of the pair: 'PEPU' (native, WPEPU pools) or an ERC-20 address."),
  tokenB: z.string().describe("The other side of the pair."),
};

export function registerPepuswapPoolInfoTool(server: McpServer): void {
  server.registerTool(
    "pepu_pepuswap_pool_info",
    {
      title: "PepuSwap pool info",
      description:
        "Read-only state of the PepuSwap (Uniswap V3) pools of a token pair across the four fee tiers: fetchPools from @pepu-chain/sdk/pepuswap reads Factory.getPool, then each pool's active liquidity, tick and sqrt price. Returns each existing pool with its fee tier, address, liquidity, tick and the price of the sorted token0 in token1. Nothing is sent.",
      inputSchema,
      annotations: REMOTE_READ,
    },
    guardedHandler(async ({ tokenA, tokenB }) => {
      const a = resolveToken(tokenA, "tokenA");
      const b = resolveToken(tokenB, "tokenB");
      const client = getPublicClient("mainnet");
      const pools = await fetchPools({ client, triples: PEPUSWAP_FEE_TIERS.map((fee) => ({ tokenA: a.address, tokenB: b.address, fee })) });
      const [dA, dB] = await Promise.all([readDecimals(client, a, "tokenA"), readDecimals(client, b, "tokenB")]);
      const found = PEPUSWAP_FEE_TIERS.flatMap((fee) => {
        const p = pools.get(poolKey(a.address, b.address, fee));
        if (!p) return [];
        const aIs0 = p.token0.toLowerCase() === a.address.toLowerCase();
        const d0 = aIs0 ? dA : dB;
        const d1 = aIs0 ? dB : dA;
        const depth = poolDepthTokens(p.liquidity, d0, d1);
        const warning = lowLiquidityWarning(p.address, fee / 10_000, depth);
        return [{ feePercent: fee / 10_000, fee, pool: p.address, token0: p.token0, token1: p.token1, liquidity: p.liquidity.toString(), depthTokens: Number(depth.toPrecision(3)), lowLiquidity: warning !== undefined, tick: p.tick, priceToken0InToken1: sqrtPriceX96ToPrice(p.sqrtPriceX96, d0, d1), ...(warning ? { warning } : {}) }];
      });
      const warnings = found.flatMap((f) => (f.warning ? [f.warning] : []));
      return jsonResult({ ready: true, nativeSideIsWpepu: a.native || b.native, pools: found, ...(warnings.length > 0 ? { warnings } : {}), message: found.length === 0 ? "No PepuSwap pool exists for this pair at any fee tier." : undefined });
    }),
  );
}
