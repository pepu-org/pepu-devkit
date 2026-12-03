/**
 * pepu_pepuswap_positions
 *
 * WHAT: The V3 liquidity positions (NonfungiblePositionManager NFTs) of an
 * address: range, in-range status, held amounts and uncollected fees, via
 * `readPositions`. Read-only (fees come from a simulated collect).
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { pepuswapAddresses, positionManagerAbi, readPositions, type PositionState } from "@pepu-chain/sdk/pepuswap";
import { REMOTE_READ } from "../annotations.js";
import { jsonResult } from "../format.js";
import { guardedHandler } from "../rpc-guard.js";
import { getPublicClient } from "../rpc.js";
import { toAddress } from "../pumppad-common.js";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
/** Positions read per multicall batch: each one costs a getPool, a slot0 and a simulated collect. */
const CHUNK = 25;

const inputSchema = {
  owner: z.string().describe("Wallet address that owns the position NFTs."),
  limit: z.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT).describe(`How many positions to return per call (1 to ${MAX_LIMIT}, default ${DEFAULT_LIMIT}).`),
  offset: z.number().int().min(0).default(0).describe("Skip this many positions (paging). Use nextOffset from the previous result."),
};

export function registerPepuswapPositionsTool(server: McpServer): void {
  server.registerTool(
    "pepu_pepuswap_positions",
    {
      title: "PepuSwap liquidity positions",
      description:
        "Read-only list of an address's PepuSwap (Uniswap V3) liquidity positions: readPositions from @pepu-chain/sdk/pepuswap enumerates the NonfungiblePositionManager NFTs and returns each position's token pair, fee tier, tick range, whether it is in range, liquidity, held amounts and uncollected fees (a simulated collect). Paged: limit (default 50, max 200) and offset, with the owner's total count in the result and nextOffset for the next page; reads are batched in multicalls. Nothing is sent.",
      inputSchema,
      annotations: REMOTE_READ,
    },
    guardedHandler(async ({ owner, limit, offset }) => {
      const client = getPublicClient("mainnet");
      const ownerAddr = toAddress(owner, "owner");
      const total = Number(await client.readContract({ address: pepuswapAddresses.positionManager, abi: positionManagerAbi, functionName: "balanceOf", args: [ownerAddr] }));
      const end = Math.min(total, offset + limit);
      const indices = Array.from({ length: Math.max(0, end - offset) }, (_, i) => BigInt(offset + i));
      const ids =
        indices.length === 0
          ? []
          : ((await client.multicall({
              allowFailure: false,
              contracts: indices.map((i) => ({ address: pepuswapAddresses.positionManager, abi: positionManagerAbi, functionName: "tokenOfOwnerByIndex", args: [ownerAddr, i] }) as const),
            })) as bigint[]);
      const positions: PositionState[] = [];
      for (let i = 0; i < ids.length; i += CHUNK) {
        positions.push(...(await readPositions({ client, owner: ownerAddr, tokenIds: ids.slice(i, i + CHUNK) })));
      }
      return jsonResult({
        ready: true,
        total,
        count: positions.length,
        offset,
        limit,
        nextOffset: end < total ? end : null,
        positions: positions.map((p) => ({
          tokenId: p.tokenId.toString(),
          token0: p.token0,
          token1: p.token1,
          feePercent: p.fee / 10_000,
          tickLower: p.tickLower,
          tickUpper: p.tickUpper,
          currentTick: p.currentTick ?? null,
          inRange: p.inRange,
          liquidity: p.liquidity.toString(),
          amount0: p.amount0.toString(),
          amount1: p.amount1.toString(),
          uncollected0: p.uncollected0.toString(),
          uncollected1: p.uncollected1.toString(),
        })),
      });
    }),
  );
}
