/**
 * pepu_prepare_pumppad_buy and pepu_prepare_pumppad_sell
 *
 * WHAT: Build the UNSIGNED transaction for a Pumppad bonding-curve trade
 * through the PumppadRouter: `buildBuyCall` (spend PEPU, get tokens) and
 * `buildSellCall` (sell tokens, get PEPU), with an optional referrer. Unless you
 * pass the minimum-out yourself, the limit comes from the contract's own quote
 * (`quoteBuy` / `quoteSell`, an eth_call of `Pumppad.quoteBuy` / `quoteSell`)
 * reduced by the slippage tolerance. Nothing is signed or sent and no key is held.
 *
 * Returns `ready: false` while Pumppad is not deployed.
 */

import { z } from "zod";
import { formatUnits } from "viem";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { buildBuyCall, buildSellCall, quoteBuy, quoteSell, readTokenState, requirePumppadAddresses, stageOf } from "@pepu-chain/sdk/pumppad";
import { annotate } from "../annotations.js";
import { actionableError } from "../errors.js";
import { jsonResult } from "../format.js";
import { guardedHandler } from "../rpc-guard.js";
import { getPublicClient } from "../rpc.js";
import { CHAIN_ID, NO_SLIPPAGE_WARNING, PUMPPAD_RISK_NOTE, UNSIGNED_NOTE, deadlineFrom, gracefully, parseAmount, presentCall, toAddress } from "../pumppad-common.js";

const common = {
  token: z.string().describe("The Pumppad token address (0x...)."),
  slippageBps: z.number().int().min(0).max(5000).default(100).describe("Slippage tolerance in bps used to derive the minimum out from the quote (default 100 = 1%). Ignored when you pass the minimum yourself."),
  referrer: z.string().optional().describe("Referrer address that earns the referrer share of the trading fee (for example the one resolved from a referral code). Omit for none; a self-referral earns nothing."),
  deadlineSeconds: z.number().int().min(30).max(86_400).default(600).describe("The router reverts after this many seconds (default 600)."),
};

const buySchema = {
  ...common,
  pepuAmount: z.string().describe("PEPU to spend, as a decimal string, e.g. '100'. Sent as the transaction value."),
  minTokensOut: z.string().regex(/^\d+$/).optional().describe("Minimum tokens out in wei. Omit to derive it from the on-chain quote and slippageBps."),
};

const sellSchema = {
  ...common,
  tokenAmount: z.string().describe("Tokens to sell, as a decimal string (Pumppad tokens have 18 decimals), e.g. '1000000'."),
  minPepuOut: z.string().regex(/^\d+$/).optional().describe("Minimum PEPU out in wei. Omit to derive it from the on-chain quote and slippageBps."),
};

const BONDED_HINT = "This token has bonded: the bonding curve is closed. Trade it on PepuSwap with pepu_pepuswap_quote and pepu_prepare_pepuswap_swap.";

export function registerPreparePumppadBuyTool(server: McpServer): void {
  server.registerTool(
    "pepu_prepare_pumppad_buy",
    {
      title: "Prepare a Pumppad buy",
      description:
        "Prepare (never send) a buy of a Pumppad token on its bonding curve through the PumppadRouter: buildBuyCall from @pepu-chain/sdk/pumppad encodes PumppadRouter.buy with the PEPU amount as value. The minimum tokens out comes from the contract's own quote (Pumppad.quoteBuy, fee included) reduced by slippageBps unless you pass minTokensOut. Returns the unsigned { to, data, value }, the quote and warnings. The buy that fills the curve is clipped, the excess is refunded and the token bonds in the same transaction. A smart account or session key can send it (the router is msg.sender based). This server never signs or holds a key. Returns ready: false while Pumppad is not deployed.",
      inputSchema: buySchema,
      annotations: annotate({ readOnly: true, idempotent: true, openWorld: true }),
    },
    guardedHandler(async ({ token, pepuAmount, minTokensOut, slippageBps, referrer, deadlineSeconds }) =>
      gracefully("Pumppad buy", async () => {
        const tokenAddr = toAddress(token, "token");
        const { router, pumppad } = requirePumppadAddresses(CHAIN_ID, ["router", "pumppad"]);
        const pepuIn = parseAmount(pepuAmount, 18, "pepuAmount");
        const client = getPublicClient("mainnet");
        const state = await readTokenState(client, pumppad, tokenAddr);
        if (stageOf(state) === "bonded") return actionableError(BONDED_HINT, "The router only trades tokens on their bonding curve.", "Use the PepuSwap tools.");
        let min: bigint;
        let quote: unknown = null;
        const warnings = [
          UNSIGNED_NOTE,
          PUMPPAD_RISK_NOTE,
          "Right after launch the fee is a higher snipe surcharge that decays to the base fee, and early buys are capped per transaction. Both are live LaunchConfig settings: the quote below already includes the fee, and pepu_pumppad_token_info shows the current window.",
          "The account must hold the PEPU being spent: sponsorship pays gas only.",
        ];
        if (minTokensOut !== undefined) {
          min = BigInt(minTokensOut);
          if (min === 0n) warnings.push(NO_SLIPPAGE_WARNING);
        } else {
          const q = await quoteBuy({ client, pumppad, token: tokenAddr, pepuIn, slippageBps });
          min = q.minTokensOut;
          quote = {
            expectedTokensOut: q.tokensOut.toString(),
            expectedTokensOutFormatted: formatUnits(q.tokensOut, 18),
            minTokensOut: q.minTokensOut.toString(),
            slippageBps,
            feePercent: q.feeBps / 100,
            feePepu: formatUnits(q.fee, 18),
            completesBonding: q.completes,
            refundPepu: formatUnits(q.refund, 18),
          };
          if (q.completes) warnings.push("This buy fills the bonding curve and bonds the token in the same transaction; the excess PEPU is refunded.");
        }
        const call = buildBuyCall({ router, token: tokenAddr, pepuIn, minTokensOut: min, ...(referrer !== undefined ? { referrer: toAddress(referrer, "referrer") } : {}), deadline: deadlineFrom(deadlineSeconds) });
        return jsonResult({ prepared: true, action: "buy", transaction: presentCall(call), quote, warnings, sdkFunction: "buildBuyCall (@pepu-chain/sdk/pumppad)" });
      })),
  );
}

export function registerPreparePumppadSellTool(server: McpServer): void {
  server.registerTool(
    "pepu_prepare_pumppad_sell",
    {
      title: "Prepare a Pumppad sell",
      description:
        "Prepare (never send) a sell of a Pumppad token back to its bonding curve through the PumppadRouter: buildSellCall from @pepu-chain/sdk/pumppad encodes PumppadRouter.sell (no value, no approval: every PumpToken reports an infinite allowance for the immutable router). The minimum PEPU out comes from the contract's own quote (Pumppad.quoteSell) reduced by slippageBps unless you pass minPepuOut. Returns the unsigned { to, data, value: 0 }, the quote and warnings. This server never signs or holds a key. Returns ready: false while Pumppad is not deployed.",
      inputSchema: sellSchema,
      annotations: annotate({ readOnly: true, idempotent: true, openWorld: true }),
    },
    guardedHandler(async ({ token, tokenAmount, minPepuOut, slippageBps, referrer, deadlineSeconds }) =>
      gracefully("Pumppad sell", async () => {
        const tokenAddr = toAddress(token, "token");
        const { router, pumppad } = requirePumppadAddresses(CHAIN_ID, ["router", "pumppad"]);
        const tokensIn = parseAmount(tokenAmount, 18, "tokenAmount");
        const client = getPublicClient("mainnet");
        const state = await readTokenState(client, pumppad, tokenAddr);
        if (stageOf(state) === "bonded") return actionableError(BONDED_HINT, "The router only trades tokens on their bonding curve.", "Use the PepuSwap tools.");
        let min: bigint;
        let quote: unknown = null;
        const noSlippage: string[] = [];
        if (minPepuOut !== undefined) {
          min = BigInt(minPepuOut);
          if (min === 0n) noSlippage.push(NO_SLIPPAGE_WARNING);
        } else {
          const q = await quoteSell({ client, pumppad, token: tokenAddr, tokensIn, slippageBps });
          min = q.minPepuOut;
          quote = { expectedPepuOut: q.pepuOut.toString(), expectedPepuOutFormatted: formatUnits(q.pepuOut, 18), minPepuOut: q.minPepuOut.toString(), slippageBps, feePercent: q.feeBps / 100, feePepu: formatUnits(q.fee, 18) };
        }
        const call = buildSellCall({ router, token: tokenAddr, tokensIn, minPepuOut: min, ...(referrer !== undefined ? { referrer: toAddress(referrer, "referrer") } : {}), deadline: deadlineFrom(deadlineSeconds) });
        return jsonResult({
          prepared: true,
          action: "sell",
          transaction: presentCall(call),
          quote,
          warnings: [
            UNSIGNED_NOTE,
            ...noSlippage,
            "The sender must hold the tokens being sold. No approval is needed for a PumpToken.",
            "The same fee applies to sells. Selling is always possible while the token is on its curve, and the curve is never paused.",
          ],
          sdkFunction: "buildSellCall (@pepu-chain/sdk/pumppad)",
        });
      })),
  );
}
