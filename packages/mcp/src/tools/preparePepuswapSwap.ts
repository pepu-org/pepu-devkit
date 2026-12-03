/**
 * pepu_prepare_pepuswap_swap
 *
 * WHAT: Builds the UNSIGNED transaction for a swap on PepuSwap (Uniswap V3):
 * the best route from `quoteBestRoute`, encoded by `buildSwap` as one
 * SwapRouter02 `multicall(deadline, ...)` (native PEPU in and out supported).
 * ERC-20 input returns the exact-amount approval as a prerequisite. Nothing is
 * signed or sent and no key is held.
 */

import { z } from "zod";
import { formatUnits } from "viem";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { applySlippageDown, applySlippageUp, buildApprove, buildSwap, pepuswapAddresses, quoteBestRoute } from "@pepu-chain/sdk/pepuswap";
import { annotate } from "../annotations.js";
import { actionableError } from "../errors.js";
import { jsonResult } from "../format.js";
import { guardedHandler } from "../rpc-guard.js";
import { getPublicClient } from "../rpc.js";
import { readDecimals, resolveToken, routeWarnings } from "../dex-common.js";
import { NO_SLIPPAGE_WARNING, UNSIGNED_NOTE, deadlineFrom, parseAmount, presentCall, toRecipient } from "../pumppad-common.js";

const inputSchema = {
  tokenIn: z.string().describe("Token to sell: 'PEPU' (native) or an ERC-20 address."),
  tokenOut: z.string().describe("Token to buy: 'PEPU' (native) or an ERC-20 address."),
  amount: z.string().describe("Decimal amount: of tokenIn for exactIn, of tokenOut for exactOut."),
  mode: z.enum(["exactIn", "exactOut"]).default("exactIn"),
  recipient: z.string().describe("Who receives the output (usually the sender)."),
  slippageBps: z.number().int().min(0).max(5000).default(100).describe("Slippage tolerance in bps (default 100 = 1%)."),
  deadlineSeconds: z.number().int().min(30).max(86_400).default(600).describe("The multicall reverts after this many seconds (default 600)."),
  minAmountOut: z.string().regex(/^\d+$/).optional().describe("exactIn only: the minimum output in wei. Omit to derive it from the quote and slippageBps. 0 is accepted but removes slippage protection."),
  maxHops: z.union([z.literal(1), z.literal(2)]).default(2),
};

export function registerPreparePepuswapSwapTool(server: McpServer): void {
  server.registerTool(
    "pepu_prepare_pepuswap_swap",
    {
      title: "Prepare a PepuSwap swap",
      description:
        "Prepare (never send) a swap on PepuSwap (Uniswap V3). quoteBestRoute from @pepu-chain/sdk/pepuswap picks the best route across fee tiers and up to two hops; buildSwap encodes SwapRouter02.multicall(deadline, [...]) with exactInput[Single] or exactOutput[Single], plus unwrapWETH9 for native PEPU out and refundETH for native PEPU in with exactOut. Returns the unsigned { to, data, value }, the route and quote, minimum out or maximum in, and for ERC-20 input the exact-amount approve to send first (SwapRouter02 does not use Permit2). This server never signs or holds a key.",
      inputSchema,
      annotations: annotate({ readOnly: true, idempotent: true, openWorld: true }),
    },
    guardedHandler(async ({ tokenIn, tokenOut, amount, mode, recipient, slippageBps, deadlineSeconds, minAmountOut, maxHops }) => {
      const tIn = resolveToken(tokenIn, "tokenIn");
      const tOut = resolveToken(tokenOut, "tokenOut");
      if (tIn.address.toLowerCase() === tOut.address.toLowerCase()) {
        actionableError("tokenIn and tokenOut are the same asset.", "Wrapping PEPU is not a swap.", "Pass two different tokens.");
      }
      const client = getPublicClient("mainnet");
      const [dIn, dOut] = await Promise.all([readDecimals(client, tIn, "tokenIn"), readDecimals(client, tOut, "tokenOut")]);
      const raw = parseAmount(amount, mode === "exactIn" ? dIn : dOut, "amount");
      const res = await quoteBestRoute({ client, mode, tokenIn: tIn.address, tokenOut: tOut.address, amount: raw, maxHops });
      if (!res.best) {
        return actionableError("No PepuSwap route has liquidity for this pair at this size.", "Every fee tier and two-hop path was checked.", "Try a smaller amount or another pair.");
      }
      const b = res.best;
      const limit = mode === "exactIn" ? (minAmountOut !== undefined ? BigInt(minAmountOut) : applySlippageDown(b.amountOut, slippageBps)) : applySlippageUp(b.amountIn, slippageBps);
      const priceImpactPercent = Number((b.priceImpact * 100).toFixed(4));
      const dust = await routeWarnings({ client, route: b.route, priceImpactPercent, decimalsByToken: new Map([[tIn.address.toLowerCase(), dIn], [tOut.address.toLowerCase(), dOut]]) });
      const call = buildSwap({ mode, route: b.route, recipient: toRecipient(recipient, "recipient"), amount: raw, limit, nativeIn: tIn.native, nativeOut: tOut.native, deadline: deadlineFrom(deadlineSeconds) });
      const approveAmount = mode === "exactIn" ? raw : limit;
      const prerequisites = tIn.native
        ? []
        : [{ description: `Approve SwapRouter02 to spend exactly ${formatUnits(approveAmount, dIn)} of ${tIn.address} (skip if the allowance already covers it)`, transaction: presentCall(buildApprove({ token: tIn.address, spender: pepuswapAddresses.swapRouter02, amount: approveAmount })) }];
      return jsonResult({
        prepared: true,
        transaction: presentCall(call),
        prerequisites,
        route: { tokens: b.route.tokens, feesBps: b.route.fees.map((f) => f / 100) },
        quote: {
          mode,
          amountIn: b.amountIn.toString(),
          amountInFormatted: formatUnits(b.amountIn, dIn),
          amountOut: b.amountOut.toString(),
          amountOutFormatted: formatUnits(b.amountOut, dOut),
          ...(mode === "exactIn" ? { minAmountOut: limit.toString() } : { maxAmountIn: limit.toString() }),
          slippageBps,
          priceImpactPercent,
        },
        warnings: [UNSIGNED_NOTE, "Slippage and price impact are the user's risk: show the quote and the limit before signing.", ...(mode === "exactIn" && limit === 0n ? [NO_SLIPPAGE_WARNING] : []), ...dust],
        sdkFunction: "buildSwap (@pepu-chain/sdk/pepuswap)",
      });
    }),
  );
}
