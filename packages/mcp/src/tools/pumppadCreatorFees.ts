/**
 * pepu_pumppad_creator_fees
 *
 * WHAT: What a creator can claim. For one token it reads `tokenState(token)`
 * (creator and unclaimed `creatorFees`) with `readTokenState` from
 * `@pepu-chain/sdk/pumppad`. For a creator address it adds the indexer's
 * per-creator totals (launches, accrued, claimed, unclaimed). Read-only:
 * claiming is `pepu_prepare_creator_fee_claim`.
 */

import { z } from "zod";
import { formatUnits } from "viem";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { isLaunchedToken, readTokenState, requirePumppadAddresses } from "@pepu-chain/sdk/pumppad";
import { REMOTE_READ } from "../annotations.js";
import { actionableError } from "../errors.js";
import { jsonResult } from "../format.js";
import { guardedHandler } from "../rpc-guard.js";
import { getPublicClient } from "../rpc.js";
import { CHAIN_ID, getIndexer, gracefully, toAddress } from "../pumppad-common.js";

const inputSchema = {
  token: z.string().optional().describe("A Pumppad token: returns its unclaimed creator fees and its creator. Give token, creator or both."),
  creator: z.string().optional().describe("A creator address: returns the indexer's totals across all their launches (needs PEPU_INDEXER_URL)."),
};

export function registerPumppadCreatorFeesTool(server: McpServer): void {
  server.registerTool(
    "pepu_pumppad_creator_fees",
    {
      title: "Pumppad creator fees",
      description:
        "Read-only creator earnings. For a token: the PEPU accrued and unclaimed (creatorFees) and the token's creator, via readTokenState from @pepu-chain/sdk/pumppad. For a creator address: launches, accrued, claimed and unclaimed fees across all their tokens from the indexer (needs PEPU_INDEXER_URL). The creator earns 50% of the 1% trading fee while the token trades on its bonding curve (no creator fee after bonding), claimable at any time by the creator only. Use pepu_prepare_creator_fee_claim to build the claim transaction. Returns ready: false while Pumppad is not deployed. Nothing is sent.",
      inputSchema,
      annotations: REMOTE_READ,
    },
    guardedHandler(async ({ token, creator }) => {
      if (token === undefined && creator === undefined) {
        actionableError("Give a token or a creator address.", "There is nothing to look up otherwise.", "Pass token, creator, or both.");
      }
      const tokenAddr = token === undefined ? undefined : toAddress(token, "token");
      const creatorAddr = creator === undefined ? undefined : toAddress(creator, "creator");
      const out: Record<string, unknown> = { ready: true };

      if (creatorAddr !== undefined) {
        const indexer = getIndexer();
        out.creatorTotals = indexer ? await indexer.getCreator(creatorAddr).catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) })) : "not configured (set PEPU_INDEXER_URL for per-creator totals)";
      }
      if (tokenAddr === undefined) return jsonResult(out);

      return gracefully("Pumppad creator fees", async () => {
        const { pumppad } = requirePumppadAddresses(CHAIN_ID, ["pumppad"]);
        const state = await readTokenState(getPublicClient("mainnet"), pumppad, tokenAddr);
        if (!isLaunchedToken(state)) {
          return jsonResult({ ...out, token: tokenAddr, isPumppadToken: false, message: "The Pumppad contract has no launch for this token." });
        }
        return jsonResult({
          ...out,
          token: tokenAddr,
          creator: state.creator,
          stage: state.bonded ? "bonded" : "curve",
          unclaimedPepu: formatUnits(state.creatorFees, 18),
          unclaimedWei: state.creatorFees.toString(),
          claimableBy: state.creator,
          ...(state.bonded ? { note: "Bonded: no new creator fees accrue after bonding. What accrued before can still be claimed." } : {}),
          ...(creatorAddr !== undefined && creatorAddr.toLowerCase() !== state.creator.toLowerCase() ? { warning: `${creatorAddr} is not this token's creator (${state.creator}); only the creator can claim.` } : {}),
          sdkFunction: "readTokenState (@pepu-chain/sdk/pumppad)",
        });
      });
    }),
  );
}
