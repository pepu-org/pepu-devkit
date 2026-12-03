/**
 * Shared helpers for the PepuSwap and Pumppad tools: graceful
 * "not deployed yet" results, indexer access, amount parsing and the
 * unsigned-transaction presenter. Nothing here signs, sends or holds a key.
 */

import { formatUnits, getAddress, isAddress, parseUnits, zeroAddress, type Address } from "viem";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { formatPepu, pepuMainnet } from "@pepu-chain/sdk";
import { PepuNotDeployedError, createIndexerClient, resolveServiceUrls, type IndexerClient, type PreparedCall, type PumppadFeeParams } from "@pepu-chain/sdk/pumppad";
import { actionableError } from "./errors.js";
import { jsonResult } from "./format.js";

export const CHAIN_ID = pepuMainnet.id;

/** Default deadline for prepared router calls, in seconds. */
export const DEFAULT_DEADLINE_SECONDS = 600;

export const UNSIGNED_NOTE =
  "Unsigned transaction request. This server never signs, never sends and never holds a key: the user's wallet (or a session key within its policy) must sign and broadcast it. Show the user the target, value and decoded intent first.";

/**
 * The shared "contracts not deployed yet" answer. `ready: false` with the
 * missing registry names and the environment variables that would supply them,
 * so a model can tell the user exactly what is pending instead of failing.
 */
export function notDeployedResult(feature: string, e: PepuNotDeployedError, alternative?: string): CallToolResult {
  return jsonResult({
    ready: false,
    deployed: false,
    feature,
    message: e.message,
    missing: e.missing,
    envVars: e.envVars,
    hint:
      "These contracts have no verified address on PEPU mainnet yet. Once they are deployed, add them to the SDK registry or set the environment variables above (for example in the MCP server's env) and call this tool again." +
      (alternative ? ` ${alternative}` : ""),
  });
}

/** Runs `fn`; a PepuNotDeployedError becomes the graceful not-deployed result, anything else propagates. */
export async function gracefully(feature: string, fn: () => Promise<CallToolResult>, alternative?: string): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof PepuNotDeployedError) return notDeployedResult(feature, e, alternative);
    throw e;
  }
}

export const INDEXER_NOT_CONFIGURED =
  "The PepuSwap + Pumppad indexer is not configured. Set PEPU_INDEXER_URL (the base URL of the indexer API, for example https://indexer.example.com) in the MCP server environment.";

/** The configured indexer client, or `null` when `PEPU_INDEXER_URL` is unset. */
export function getIndexer(): IndexerClient | null {
  const { indexerUrl } = resolveServiceUrls();
  return indexerUrl === null ? null : createIndexerClient({ baseUrl: indexerUrl });
}

export function toAddress(value: string, label: string): Address {
  if (!isAddress(value, { strict: false })) {
    actionableError(`${label} "${value}" is not a valid address.`, "It must be 0x-prefixed with 40 hex characters.", `Pass a valid ${label}.`);
  }
  return getAddress(value);
}

/** Like `toAddress`, but rejects the zero address (a transfer there burns the funds). */
export function toRecipient(value: string, label: string): Address {
  const a = toAddress(value, label);
  if (a === zeroAddress) {
    actionableError(`${label} is the zero address.`, "Funds sent there are lost.", `Pass the wallet that should receive them as ${label}.`);
  }
  return a;
}

/** The warning added when the caller passes an explicit minimum output of 0. */
export const NO_SLIPPAGE_WARNING = "The minimum output is 0, so this transaction has no slippage protection: it succeeds at any price, including after a sandwich or a large price move. Derive the minimum from a quote instead.";

/** A decimal string such as "12.5" to base units; fails with an actionable message. */
export function parseAmount(value: string, decimals: number, label: string): bigint {
  try {
    const v = parseUnits(value, decimals);
    if (v <= 0n) throw new Error("not positive");
    return v;
  } catch {
    return actionableError(`${label} "${value}" is not a valid positive amount.`, `Expected a decimal string with at most ${decimals} decimals.`, "Pass something like '2.5'.");
  }
}

export function deadlineFrom(seconds: number | undefined): bigint {
  return BigInt(Math.floor(Date.now() / 1000) + (seconds ?? DEFAULT_DEADLINE_SECONDS));
}

/** `{ to, data, value }` for a wallet, with the value also as PEPU. */
export function presentCall(call: PreparedCall) {
  return { to: call.to, data: call.data, value: call.value.toString(), valuePepu: formatPepu(call.value), chainId: CHAIN_ID };
}

export function pepu(wei: bigint): string {
  return formatUnits(wei, 18);
}

/** Shown on every Pumppad output: the one-sentence risk framing. */
export const PUMPPAD_RISK_NOTE =
  "Pumppad tokens are created by anyone and can lose all their value. Trades pay a 1% fee (higher in the first minute after launch). Never present a launch or a buy as an investment.";

const pct = (bps: number): string => `${bps / 100}%`;

/** One sentence of the live fee settings read from LaunchConfig (never a hardcoded number). */
export function describeFees(f: PumppadFeeParams): string {
  return (
    `Live LaunchConfig settings: trading fee ${pct(f.baseFeeBps)} on the curve, split creator ${pct(f.creatorBps)}, protocol ${pct(f.protocolBps)} (${pct(f.protocolBurnBps)} of it burned) and referrer ${pct(f.referrerBps)} of the fee ` +
    `(no referrer: protocol); the snipe surcharge starts at ${pct(f.snipeStartBps)} and decays to the base fee over ${f.snipeDuration} s (burned); ` +
    `for the first ${f.maxBuyWindow} s a single buy may not return more than ${pct(f.maxBuyBps)} of supply.`
  );
}
