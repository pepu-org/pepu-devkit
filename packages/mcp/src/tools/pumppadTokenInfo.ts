/**
 * pepu_pumppad_token_info
 *
 * WHAT: Everything known about one Pumppad token: its on-chain facts (name,
 * symbol, supply, creator, stage, curve parameters, bonding progress, price,
 * market cap, anti-snipe window, the V3 pool it bonds into) from `readTokenInfo`
 * in `@pepu-chain/sdk/pumppad`, plus the indexer's launch record (volume,
 * trades, creator fees) when `PEPU_INDEXER_URL` is set. Read-only.
 *
 * Degrades with `ready: false` while Pumppad is not deployed.
 */

import { z } from "zod";
import { formatUnits } from "viem";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { readTokenInfo, requirePumppadAddresses } from "@pepu-chain/sdk/pumppad";
import { REMOTE_READ } from "../annotations.js";
import { jsonResult } from "../format.js";
import { guardedHandler } from "../rpc-guard.js";
import { getPublicClient } from "../rpc.js";
import { CHAIN_ID, PUMPPAD_RISK_NOTE, getIndexer, gracefully, toAddress } from "../pumppad-common.js";

const inputSchema = {
  token: z.string().describe("The Pumppad token address (0x...)."),
};

export function registerPumppadTokenInfoTool(server: McpServer): void {
  server.registerTool(
    "pepu_pumppad_token_info",
    {
      title: "Pumppad token info",
      description:
        "Read-only facts about one Pumppad token with readTokenInfo from @pepu-chain/sdk/pumppad: name, symbol and supply, the creator, the stage (curve, bond-pending or bonded), the curve parameters the token snapshotted at launch, bonding progress, spot price and market cap in PEPU, the V3 pool it bonds into, and the anti-snipe window (decaying fee and max-buy cap). Adds the indexer's launch record (volume, trades, creator fees) when PEPU_INDEXER_URL is set. Reports isPumppadToken false when the address was not launched through Pumppad. Returns ready: false with the missing contracts while Pumppad is not deployed. Nothing is sent.",
      inputSchema,
      annotations: REMOTE_READ,
    },
    guardedHandler(async ({ token }) => {
      const tokenAddr = toAddress(token, "token");
      return gracefully("Pumppad token info", async () => {
        const { pumppad, config } = requirePumppadAddresses(CHAIN_ID, ["pumppad", "config"]);
        const client = getPublicClient("mainnet");
        const info = await readTokenInfo({ client, pumppad, config, token: tokenAddr, nowSeconds: Math.floor(Date.now() / 1000) });
        if (info === null) {
          return jsonResult({ ready: true, token: tokenAddr, isPumppadToken: false, message: "The Pumppad contract has no launch for this token: it was not launched through Pumppad (or the registry address is wrong)." });
        }
        const indexer = getIndexer();
        let launch: unknown = null;
        if (indexer) {
          try {
            launch = await indexer.getLaunch(tokenAddr);
          } catch (e) {
            launch = { error: e instanceof Error ? e.message : String(e) };
          }
        }
        return jsonResult({
          ready: true,
          token: tokenAddr,
          isPumppadToken: true,
          name: info.name,
          symbol: info.symbol,
          totalSupply: info.totalSupply.toString(),
          totalSupplyFormatted: formatUnits(info.totalSupply, 18),
          creator: info.state.creator,
          stage: info.stage,
          launchedAt: info.state.launchedAt,
          bondingProgressPercent: info.progress.progressBps / 100,
          netPepuInCurve: formatUnits(info.state.realPepu, 18),
          targetPepu: formatUnits(info.state.targetPepu, 18),
          tokensSold: formatUnits(info.state.tokensSold, 18),
          priceInPepu: formatUnits(info.priceWei, 18),
          marketCapInPepu: formatUnits(info.marketCapWei, 18),
          bondingPool: info.bondingPool,
          positionId: info.stage === "bonded" ? info.state.positionId.toString() : null,
          unclaimedCreatorFeesPepu: formatUnits(info.state.creatorFees, 18),
          antiSnipe:
            info.snipe.snipeSecondsLeft > 0 || info.snipe.maxBuyActive
              ? { feePercent: info.snipe.feeBps / 100, snipeSecondsLeft: info.snipe.snipeSecondsLeft, maxBuyActive: info.snipe.maxBuyActive, maxBuySecondsLeft: info.snipe.maxBuySecondsLeft, maxBuyTokens: formatUnits(info.snipe.maxBuyTokens, 18) }
              : null,
          nextStep:
            info.stage === "bonded"
              ? "Bonded: trade it on PepuSwap (Uniswap V3, 1% pool) with pepu_pepuswap_quote and pepu_prepare_pepuswap_swap."
              : info.stage === "bond-pending"
                ? "The curve is full but the pool is not created yet: pepu_pumppad_curve_progress returns the transaction that completes bonding."
                : "Trade on the bonding curve with pepu_prepare_pumppad_buy and pepu_prepare_pumppad_sell.",
          indexer: indexer ? launch : "not configured (set PEPU_INDEXER_URL for volume, trades and creator fee totals)",
          risk: PUMPPAD_RISK_NOTE,
          sdkFunction: "readTokenInfo (@pepu-chain/sdk/pumppad)",
        });
      });
    }),
  );
}
