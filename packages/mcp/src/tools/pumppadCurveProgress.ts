/**
 * pepu_pumppad_curve_progress
 *
 * WHAT: How close a Pumppad token is to bonding. Bonding is the point where
 * the net PEPU in the bonding curve (buys minus sells, after fees) reaches the
 * launch's own target (snapshotted from LaunchConfig when it launched): the
 * curve then bonds into a full-range 1% Uniswap V3 pool (PepuSwap) with locked liquidity. Reads the
 * token's on-chain state with `readTokenInfo` and applies `bondingProgress`
 * (both from `@pepu-chain/sdk/pumppad`). When the curve is full but the pool was
 * not created (a deferred bond), it also returns the transaction that
 * completes bonding (`buildBondCall`, `buildAlignStepCall`). Read-only.
 */

import { z } from "zod";
import { formatUnits } from "viem";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { bondingProgress, buildAlignStepCall, buildBondCall, readTokenInfo, requirePumppadAddresses } from "@pepu-chain/sdk/pumppad";
import { REMOTE_READ } from "../annotations.js";
import { actionableError } from "../errors.js";
import { jsonResult } from "../format.js";
import { guardedHandler } from "../rpc-guard.js";
import { getPublicClient } from "../rpc.js";
import { CHAIN_ID, describeFees, gracefully, presentCall, toAddress } from "../pumppad-common.js";

const inputSchema = {
  token: z.string().describe("The Pumppad token address (0x...)."),
};

export function registerPumppadCurveProgressTool(server: McpServer): void {
  server.registerTool(
    "pepu_pumppad_curve_progress",
    {
      title: "Pumppad bonding progress",
      description:
        "Read-only bonding progress of one Pumppad token: net PEPU in the curve (buys minus sells after fees) against the token's own target, as a percentage, with the PEPU still needed and the gross buy that would fill the curve (bondingProgress from @pepu-chain/sdk/pumppad, state from readTokenInfo). The target is the one the token snapshotted at launch. Stages: curve (trading on the bonding curve), bond-pending (the curve is full but the V3 pool was not created yet; anyone can complete bonding, and the tool returns the unsigned bond and alignStep transactions for it) and bonded (liquidity is locked in a 1% Uniswap V3 pool; trade on PepuSwap). Returns ready: false while Pumppad is not deployed. Nothing is sent.",
      inputSchema,
      annotations: REMOTE_READ,
    },
    guardedHandler(async ({ token }) => {
      const tokenAddr = toAddress(token, "token");
      return gracefully("Pumppad bonding progress", async () => {
        const { pumppad, config } = requirePumppadAddresses(CHAIN_ID, ["pumppad", "config"]);
        const info = await readTokenInfo({ client: getPublicClient("mainnet"), pumppad, config, token: tokenAddr, nowSeconds: Math.floor(Date.now() / 1000) });
        if (info === null) {
          return actionableError(`${tokenAddr} is not a Pumppad launch.`, "The Pumppad contract has no state for it.", "Check the address with pepu_pumppad_token_info.");
        }
        const p = bondingProgress({ realPepu: info.state.realPepu, targetPepu: info.state.targetPepu, bonded: info.state.bonded, feeBps: info.snipe.feeBps });
        const fees = info.fees;
        const complete =
          info.stage === "bond-pending"
            ? {
                note: "The curve is full but bonding did not finish (the pool was seeded or poisoned before bonding). Sells stay open. Anyone can complete it: send the bond transaction; if it reverts with NotAligned, send alignStep repeatedly until it returns true (each call is bounded), then bond again.",
                bond: presentCall(buildBondCall({ pumppad, token: tokenAddr })),
                alignStep: presentCall(buildAlignStepCall({ pumppad, token: tokenAddr })),
              }
            : null;
        return jsonResult({
          ready: true,
          token: tokenAddr,
          stage: info.stage,
          bonded: p.bonded,
          progressPercent: p.progressBps / 100,
          netPepu: formatUnits(p.netPepu, 18),
          targetPepu: formatUnits(p.targetPepu, 18),
          remainingPepu: formatUnits(p.remainingPepu, 18),
          grossBuyToFillPepu: formatUnits(p.grossToFill, 18),
          bondingPool: info.bondingPool,
          completeBonding: complete,
          note:
            info.stage === "bonded"
              ? "Bonded: the curve is closed and the token trades on PepuSwap in a full-range 1% pool whose liquidity is locked forever. There is no creator fee after bonding."
              : `The buy that fills the curve is clipped to the room left (the excess is refunded) and bonds in the same transaction. Before bonding the fee is split as follows. ${describeFees(fees)}`,
          sdkFunction: "bondingProgress, readTokenInfo (@pepu-chain/sdk/pumppad)",
        });
      });
    }),
  );
}
