/**
 * Read-tool guard: a small bounded retry with backoff for rate-limited RPC
 * calls (HTTP 429), and a mapper that turns viem and contract errors into one
 * concise, actionable message instead of a multi-kilobyte request dump.
 */

import { BaseError } from "viem";
import { PepuToolError, actionableError } from "./errors.js";

const MAX_MESSAGE = 300;

/** Known contract custom errors (Pumppad, PumppadRouter, SponsorPool, LaunchConfig, V3 periphery) to a short explanation and fix. */
const CONTRACT_ERRORS: Record<string, { why: string; fix: string }> = {
  UnknownToken: { why: "The Pumppad contract has no launch for this token.", fix: "Check the address with pepu_pumppad_token_info; only tokens launched through Pumppad trade on the curve." },
  AmountExceedsSold: { why: "The amount to sell is larger than the tokens sold along the curve.", fix: "Sell a smaller amount." },
  AlreadyBonded: { why: "The token has bonded; the bonding curve is closed.", fix: "Trade it on PepuSwap with pepu_pepuswap_quote and pepu_prepare_pepuswap_swap." },
  CurveComplete: { why: "The bonding curve is full.", fix: "Use pepu_pumppad_curve_progress to complete bonding." },
  CurveNotComplete: { why: "The bonding curve is not full yet.", fix: "Check pepu_pumppad_curve_progress." },
  DeadlineExpired: { why: "The deadline has passed.", fix: "Prepare the transaction again with a later deadline." },
  InitialBuyTooLarge: { why: "The initial buy exceeds the on-chain cap.", fix: "Lower initialBuyPepu." },
  InsufficientLaunchFee: { why: "The value sent is below the launch fee.", fix: "Send at least the launch fee (LaunchConfig.launchFee())." },
  LaunchesPausedError: { why: "New launches are paused.", fix: "Try again later." },
  MaxBuyExceeded: { why: "A single buy may not return more than the anti-snipe cap early after launch.", fix: "Buy a smaller amount or wait until the cap window ends." },
  NotCreator: { why: "Only the token creator can do this.", fix: "Send it from the creator wallet." },
  NothingToClaim: { why: "No creator fees have accrued.", fix: "Check pepu_pumppad_creator_fees." },
  Slippage: { why: "The output is below the minimum.", fix: "Raise slippageBps or quote again." },
  ZeroAmount: { why: "The amount is zero.", fix: "Pass a positive amount." },
  ZeroAddress: { why: "A zero address was supplied.", fix: "Pass a real address." },
  InsufficientPoolBalance: { why: "The SponsorPool does not hold enough PEPU to pay the launch fee.", fix: "Launch without a voucher and pay the launch fee yourself." },
  DailyBudgetExceeded: { why: "The SponsorPool's daily sponsorship budget is used up.", fix: "Launch without a voucher, or try again after the budget resets." },
  VoucherExpired: { why: "The sponsor voucher has expired.", fix: "Request a new voucher." },
  NonceAlreadyUsed: { why: "The sponsor voucher was already used.", fix: "Request a new voucher." },
  WrongCreator: { why: "The sender is not the voucher's creator.", fix: "Sign with the wallet the voucher was issued to." },
  PerAddressCapReached: { why: "This creator reached the per-address limit of sponsored launches.", fix: "Launch without a voucher." },
};

function errorName(e: unknown): string | undefined {
  if (e instanceof BaseError) {
    const hit = e.walk((x) => typeof (x as { data?: { errorName?: unknown } }).data?.errorName === "string") as { data?: { errorName?: string } } | null;
    if (hit?.data?.errorName) return hit.data.errorName;
  }
  const msg = e instanceof Error ? e.message : String(e);
  const m = /(?:reverted with the following (?:custom )?(?:reason|error):\s*|Error:\s*)([A-Z][A-Za-z0-9]+)\(/.exec(msg);
  if (m?.[1]) return m[1];
  for (const name of Object.keys(CONTRACT_ERRORS)) if (new RegExp(String.raw`\b${name}\b`).test(msg)) return name;
  return undefined;
}

export function isRateLimited(e: unknown): boolean {
  if (e instanceof BaseError) {
    const hit = e.walk((x) => (x as { status?: unknown }).status === 429);
    if (hit) return true;
  }
  const msg = e instanceof Error ? e.message : String(e);
  return /\b429\b|rate.?limit|too many requests/i.test(msg.slice(0, 4000));
}

function concise(e: unknown): string {
  const short = e instanceof BaseError ? e.shortMessage : e instanceof Error ? e.message.split("\n")[0] ?? "" : String(e);
  return short.length > MAX_MESSAGE ? `${short.slice(0, MAX_MESSAGE)}...` : short;
}

/** Throws a PepuToolError with a short message for any error. Tool errors pass through unchanged. */
export function toToolError(e: unknown): never {
  if (e instanceof PepuToolError) throw e;
  const name = errorName(e);
  const known = name === undefined ? undefined : CONTRACT_ERRORS[name];
  if (name !== undefined && known) return actionableError(`The contract reverted with ${name}.`, known.why, known.fix);
  if (isRateLimited(e)) return actionableError("The RPC endpoint is rate limiting requests.", "Retries with backoff did not clear it.", "Wait a few seconds and call again, or set PEPU_RPC_URL to a dedicated endpoint.");
  if (name !== undefined) return actionableError(`The contract reverted with ${name}.`, concise(e), "Check the inputs and the token's state.");
  return actionableError("The read failed.", concise(e), "Check the inputs and try again; if it persists the RPC may be unavailable.");
}

export interface RetryOptions {
  attempts?: number;
  baseDelayMs?: number;
}

/** Retries `fn` on HTTP 429 / rate-limit errors with exponential backoff (default 3 attempts). */
export async function withRpcRetry<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const attempts = opts.attempts ?? 3;
  const base = opts.baseDelayMs ?? 400;
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      if (!isRateLimited(e) || i === attempts - 1) throw e;
      await new Promise((r) => setTimeout(r, base * 2 ** i));
    }
  }
  throw last;
}

/** Retry on rate limits, then map any failure to a concise PepuToolError. */
export async function guarded<T>(fn: () => Promise<T>, opts?: RetryOptions): Promise<T> {
  try {
    return await withRpcRetry(fn, opts);
  } catch (e) {
    return toToolError(e);
  }
}

/** Wraps a tool handler so every failure is retried (rate limits) and mapped to a concise error. */
export function guardedHandler<A extends unknown[], R>(handler: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
  return (...args: A) => guarded(() => handler(...args));
}
