/**
 * pepu_prepare_creator_fee_claim
 *
 * WHAT: Builds the UNSIGNED transaction a Pumppad token's creator sends to
 * claim accrued trading fees: `buildClaimCreatorFeesCall` encodes
 * `Pumppad.claimCreatorFees(token, to)`. It first reads the creator and the
 * accrued amount (`readTokenState`) and warns when the claimer is not the
 * creator or there is nothing to claim. Nothing is signed or sent and no key
 * is held.
 */

import { z } from "zod";
import { formatUnits } from "viem";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { buildClaimCreatorFeesCall, isLaunchedToken, readTokenState, requirePumppadAddresses } from "@pepu-chain/sdk/pumppad";
import { annotate } from "../annotations.js";
import { actionableError } from "../errors.js";
import { jsonResult } from "../format.js";
import { guardedHandler } from "../rpc-guard.js";
import { getPublicClient } from "../rpc.js";
import { CHAIN_ID, UNSIGNED_NOTE, gracefully, presentCall, toAddress, toRecipient } from "../pumppad-common.js";

const inputSchema = {
  token: z.string().describe("The Pumppad token whose creator fees to claim."),
  to: z.string().optional().describe("Where the PEPU goes. Defaults to the token's creator."),
  claimer: z.string().optional().describe("The wallet that will send the transaction. Only used to warn when it is not the creator."),
};

export function registerPrepareCreatorFeeClaimTool(server: McpServer): void {
  server.registerTool(
    "pepu_prepare_creator_fee_claim",
    {
      title: "Prepare a creator fee claim",
      description:
        "Prepare (never send) the claim of a Pumppad token's accrued creator fees: buildClaimCreatorFeesCall from @pepu-chain/sdk/pumppad encodes Pumppad.claimCreatorFees(token, to). It reads the creator and the accrued fees first (readTokenState) and warns if the claimer is not the creator (the call would revert, only the creator can claim) or nothing has accrued. Returns the unsigned { to, data, value: 0 }. Claims are pull-based and never expire. This server never signs or holds a key. Returns ready: false while Pumppad is not deployed.",
      inputSchema,
      annotations: annotate({ readOnly: true, idempotent: true, openWorld: true }),
    },
    guardedHandler(async ({ token, to, claimer }) =>
      gracefully("Pumppad creator fee claim", async () => {
        const tokenAddr = toAddress(token, "token");
        const { pumppad } = requirePumppadAddresses(CHAIN_ID, ["pumppad"]);
        const state = await readTokenState(getPublicClient("mainnet"), pumppad, tokenAddr);
        if (!isLaunchedToken(state)) {
          return actionableError(`${tokenAddr} is not a Pumppad launch: the Pumppad contract has no creator on record for it.`, "There are no creator fees to claim for a token that was not launched through Pumppad.", "Check the address with pepu_pumppad_token_info.");
        }
        const recipient = to === undefined ? state.creator : toRecipient(to, "to");
        const warnings = [UNSIGNED_NOTE];
        if (claimer !== undefined && toAddress(claimer, "claimer").toLowerCase() !== state.creator.toLowerCase()) {
          warnings.push(`The claimer ${claimer} is not the token's creator (${state.creator}). Only the creator can claim; the call would revert with NotCreator.`);
        }
        if (state.creatorFees === 0n) warnings.push("Nothing has accrued for this token: the claim would revert with NothingToClaim.");
        const call = buildClaimCreatorFeesCall({ pumppad, token: tokenAddr, to: recipient });
        return jsonResult({
          prepared: true,
          action: "claimCreatorFees",
          transaction: presentCall(call),
          creator: state.creator,
          recipient,
          accruedPepu: formatUnits(state.creatorFees, 18),
          accruedWei: state.creatorFees.toString(),
          warnings,
          sdkFunction: "buildClaimCreatorFeesCall (@pepu-chain/sdk/pumppad)",
        });
      })),
  );
}
