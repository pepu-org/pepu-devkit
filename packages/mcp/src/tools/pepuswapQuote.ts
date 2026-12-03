/**
 * pepu_pepuswap_quote
 *
 * WHAT: Read-only quote on PepuSwap (Uniswap V3): the best route across the
 * four fee tiers and up to two hops through WPEPU, USDC and USDT, for an exact
 * input or an exact output, via `quoteBestRoute` (QuoterV2 eth_calls). Never
 * sends a transaction.
 */

import { z } from "zod";
import { formatUnits } from "viem";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { applySlippageDown, applySlippageUp, quoteBestRoute } from "@pepu-chain/sdk/pepuswap";
import { REMOTE_READ } from "../annotations.js";
import { actionableError } from "../errors.js";
import { jsonResult } from "../format.js";
import { guardedHandler } from "../rpc-guard.js";
import { getPublicClient } from "../rpc.js";
import { readDecimals, resolveToken, routeWarnings } from "../dex-common.js";
import { parseAmount } from "../pumppad-common.js";

export const swapInputSchema = {
  tokenIn: z.string().describe("Token to sell: 'PEPU' (native) or an ERC-20 address."),
  tokenOut: z.string().describe("Token to buy: 'PEPU' (native) or an ERC-20 address."),
  amount: z.string().describe("Decimal amount: of tokenIn for mode exactIn, of tokenOut for mode exactOut."),
  mode: z.enum(["exactIn", "exactOut"]).default("exactIn").describe("exactIn: sell this much. exactOut: buy exactly this much."),
  maxHops: z.union([z.literal(1), z.literal(2)]).default(2).describe("1 = direct pools only, 2 = also route through WPEPU, USDC and USDT."),
  slippageBps: z.number().int().min(0).max(5000).default(100).describe("Tolerance for the min-out / max-in figure, in bps (default 100 = 1%)."),
};

export function registerPepuswapQuoteTool(server: McpServer): void {
  server.registerTool(
    "pepu_pepuswap_quote",
    {
      title: "Quote a PepuSwap swap",
      description:
        "Read-only quote on PepuSwap (Uniswap V3): quoteBestRoute from @pepu-chain/sdk/pepuswap tries every fee tier (100, 500, 3000, 10000) directly and through WPEPU, USDC and USDT (up to 2 hops), using QuoterV2 eth_calls, and returns the best route with the quoted amounts, a slippage-adjusted minimum out (exactIn) or maximum in (exactOut), price impact and the L2 gas estimate (L1 data cost is not included). 'PEPU' means native PEPU; the pools see WPEPU and the router wraps and unwraps. Nothing is sent.",
      inputSchema: swapInputSchema,
      annotations: REMOTE_READ,
    },
    guardedHandler(async ({ tokenIn, tokenOut, amount, mode, maxHops, slippageBps }) => {
      const tIn = resolveToken(tokenIn, "tokenIn");
      const tOut = resolveToken(tokenOut, "tokenOut");
      if (tIn.address.toLowerCase() === tOut.address.toLowerCase()) {
        actionableError("tokenIn and tokenOut are the same asset.", "Wrapping PEPU is not a swap.", "Pass two different tokens (WPEPU.deposit/withdraw wraps).");
      }
      const client = getPublicClient("mainnet");
      const [dIn, dOut] = await Promise.all([readDecimals(client, tIn, "tokenIn"), readDecimals(client, tOut, "tokenOut")]);
      const raw = parseAmount(amount, mode === "exactIn" ? dIn : dOut, "amount");
      const res = await quoteBestRoute({ client, mode, tokenIn: tIn.address, tokenOut: tOut.address, amount: raw, maxHops });
      if (!res.best) {
        return jsonResult({ ready: true, routeFound: false, message: "No route with liquidity between these tokens at this size.", routesTried: res.routesTried });
      }
      const b = res.best;
      const minOut = applySlippageDown(b.amountOut, slippageBps);
      const maxIn = applySlippageUp(b.amountIn, slippageBps);
      const priceImpactPercent = Number((b.priceImpact * 100).toFixed(4));
      const warnings = await routeWarnings({ client, route: b.route, priceImpactPercent, decimalsByToken: new Map([[tIn.address.toLowerCase(), dIn], [tOut.address.toLowerCase(), dOut]]) });
      return jsonResult({
        ready: true,
        routeFound: true,
        mode,
        route: { tokens: b.route.tokens, feesBps: b.route.fees.map((f) => f / 100), hops: b.route.fees.length },
        amountIn: b.amountIn.toString(),
        amountInFormatted: formatUnits(b.amountIn, dIn),
        amountOut: b.amountOut.toString(),
        amountOutFormatted: formatUnits(b.amountOut, dOut),
        ...(mode === "exactIn"
          ? { minAmountOut: minOut.toString(), minAmountOutFormatted: formatUnits(minOut, dOut) }
          : { maxAmountIn: maxIn.toString(), maxAmountInFormatted: formatUnits(maxIn, dIn) }),
        slippageBps,
        priceImpactPercent,
        ...(warnings.length > 0 ? { warnings } : {}),
        gasEstimateL2: b.gasEstimate.toString(),
        nativeIn: tIn.native,
        nativeOut: tOut.native,
        routesQuoted: res.all.length,
      });
    }),
  );
}
