/**
 * pepu_pumppad_list_launches
 *
 * WHAT: Lists Pumppad launches (new, trending, about to bond, bonded)
 * from the PepuSwap + Pumppad indexer API with `createIndexerClient`
 * (`@pepu-chain/sdk/pumppad`). The list lives in the indexer, not on chain,
 * so this needs `PEPU_INDEXER_URL`. Read-only.
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { REMOTE_READ } from "../annotations.js";
import { jsonResult } from "../format.js";
import { guardedHandler } from "../rpc-guard.js";
import { INDEXER_NOT_CONFIGURED, PUMPPAD_RISK_NOTE, getIndexer, gracefully, toAddress } from "../pumppad-common.js";

const inputSchema = {
  filter: z.enum(["new", "trending", "about-to-bond", "bonded"]).default("new").describe("new: newest first. trending: most volume in the last 6 hours. about-to-bond: closest to filling the bonding curve. bonded: most recently bonded."),
  creator: z.string().optional().describe("Only launches by this creator address."),
  limit: z.number().int().min(1).max(50).default(10).describe("How many launches to return (1 to 50)."),
  offset: z.number().int().min(0).default(0).describe("Skip this many (paging)."),
};

export function registerPumppadListLaunchesTool(server: McpServer): void {
  server.registerTool(
    "pepu_pumppad_list_launches",
    {
      title: "List Pumppad launches",
      description:
        "List Pumppad token launches from the indexer API with createIndexerClient from @pepu-chain/sdk/pumppad: new, trending, about-to-bond or bonded, optionally for one creator, with price, volume, market cap, bonding progress (0 to 1), stage and creator fees per launch. Needs PEPU_INDEXER_URL (the indexer has no public default yet); without it the tool says so instead of failing. Read-only.",
      inputSchema,
      annotations: REMOTE_READ,
    },
    guardedHandler(async ({ filter, creator, limit, offset }) =>
      gracefully("Pumppad launch list", async () => {
      const indexer = getIndexer();
      if (!indexer) return jsonResult({ ready: false, configured: false, message: INDEXER_NOT_CONFIGURED });
      const list = await indexer.listLaunches({ filter, limit, offset, ...(creator !== undefined ? { creator: toAddress(creator, "creator") } : {}) });
      return jsonResult({
        ready: true,
        filter,
        count: list.items.length,
        total: list.total ?? null,
        offset: list.offset,
        launches: list.items.map((l) => ({
          token: l.token,
          name: l.name,
          symbol: l.symbol,
          creator: l.creator,
          launchedAt: l.launchedAt,
          stage: l.stage,
          bondingProgress: l.progress,
          bonded: l.bonded,
          priceUsd: l.priceUsd,
          marketCapUsd: l.marketCapUsd,
          volumeUsd: l.volumeUsd,
          tradeCount: l.tradeCount,
          creatorFeesUnclaimedPepu: l.creatorFeesAccruedPepu - l.creatorFeesClaimedPepu,
        })),
        risk: PUMPPAD_RISK_NOTE,
        sdkFunction: "createIndexerClient (@pepu-chain/sdk/pumppad)",
      });
      }),
    ),
  );
}
