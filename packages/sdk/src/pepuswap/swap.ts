import { encodeFunctionData, erc20Abi } from "viem";
import type { Address, Hex } from "viem";

import { swapRouter02Abi } from "./abi.js";
import { pepuswapAddresses } from "./addresses.js";
import { encodePath, encodePathReversed } from "./route.js";
import type { V3Route } from "./route.js";

/** An unsigned call. This module never signs or sends. */
export interface PreparedCall {
  to: Address;
  data: Hex;
  /** Native PEPU to send with the call, in wei. */
  value: bigint;
}

/** SwapRouter02 sentinel: "the router itself" (hold the output so it can be unwrapped). */
export const ROUTER_ADDRESS_THIS: Address = "0x0000000000000000000000000000000000000002";

export interface BuildSwapParams {
  mode: "exactIn" | "exactOut";
  /** The route in WPEPU terms (the pools only know WPEPU). */
  route: V3Route;
  /** Who receives the output (a native-out swap unwraps to this address). */
  recipient: Address;
  /** exactIn: amount sold. exactOut: amount bought. */
  amount: bigint;
  /** exactIn: minimum output. exactOut: maximum input. */
  limit: bigint;
  /** Pay with native PEPU: the router wraps `value` itself. */
  nativeIn?: boolean;
  /** Receive native PEPU: the router unwraps WPEPU to `recipient`. */
  nativeOut?: boolean;
  /** Unix seconds; the whole multicall reverts afterwards. */
  deadline: bigint;
  swapRouter02?: Address;
}

/**
 * One swap through SwapRouter02, always wrapped in `multicall(deadline, ...)`.
 *
 * - Native in: `value` is sent and the router wraps it when it pays the first
 *   pool (the router's `pay` wraps when `tokenIn` is WPEPU and it holds the
 *   ETH). An exact-out swap sends the maximum and appends `refundETH`.
 * - Native out: the swap pays the router (`ADDRESS_THIS`) and `unwrapWETH9`
 *   forwards native PEPU to `recipient`.
 * - ERC-20 in needs a prior approval of exactly the spent amount to the router
 *   (see {@link buildApprove}); SwapRouter02 does not use Permit2.
 */
export function buildSwap(p: BuildSwapParams): PreparedCall {
  const router = p.swapRouter02 ?? pepuswapAddresses.swapRouter02;
  const first = p.route.tokens[0];
  const last = p.route.tokens[p.route.tokens.length - 1];
  const fee = p.route.fees[0];
  if (first === undefined || last === undefined || fee === undefined) throw new RangeError("A route needs at least one hop.");
  if (p.amount <= 0n) throw new RangeError("amount must be greater than 0.");
  const single = p.route.fees.length === 1;
  const swapRecipient = p.nativeOut === true ? ROUTER_ADDRESS_THIS : p.recipient;
  const calls: Hex[] = [];

  if (p.mode === "exactIn") {
    calls.push(
      single
        ? encodeFunctionData({
            abi: swapRouter02Abi,
            functionName: "exactInputSingle",
            args: [{ tokenIn: first, tokenOut: last, fee, recipient: swapRecipient, amountIn: p.amount, amountOutMinimum: p.limit, sqrtPriceLimitX96: 0n }],
          })
        : encodeFunctionData({
            abi: swapRouter02Abi,
            functionName: "exactInput",
            args: [{ path: encodePath(p.route), recipient: swapRecipient, amountIn: p.amount, amountOutMinimum: p.limit }],
          }),
    );
    if (p.nativeOut === true) calls.push(encodeFunctionData({ abi: swapRouter02Abi, functionName: "unwrapWETH9", args: [p.limit, p.recipient] }));
  } else {
    calls.push(
      single
        ? encodeFunctionData({
            abi: swapRouter02Abi,
            functionName: "exactOutputSingle",
            args: [{ tokenIn: first, tokenOut: last, fee, recipient: swapRecipient, amountOut: p.amount, amountInMaximum: p.limit, sqrtPriceLimitX96: 0n }],
          })
        : encodeFunctionData({
            abi: swapRouter02Abi,
            functionName: "exactOutput",
            args: [{ path: encodePathReversed(p.route), recipient: swapRecipient, amountOut: p.amount, amountInMaximum: p.limit }],
          }),
    );
    if (p.nativeOut === true) calls.push(encodeFunctionData({ abi: swapRouter02Abi, functionName: "unwrapWETH9", args: [p.amount, p.recipient] }));
    if (p.nativeIn === true) calls.push(encodeFunctionData({ abi: swapRouter02Abi, functionName: "refundETH" }));
  }

  return {
    to: router,
    data: encodeFunctionData({ abi: swapRouter02Abi, functionName: "multicall", args: [p.deadline, calls] }),
    value: p.nativeIn === true ? (p.mode === "exactIn" ? p.amount : p.limit) : 0n,
  };
}

/** Classic ERC-20 `approve(spender, amount)`. Prefer the exact amount over an unlimited approval. */
export function buildApprove(p: { token: Address; spender: Address; amount: bigint }): PreparedCall {
  return { to: p.token, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [p.spender, p.amount] }), value: 0n };
}

/** Whether `allowance` already covers `needed` (so no approval transaction is required). */
export function needsApproval(allowance: bigint, needed: bigint): boolean {
  return allowance < needed;
}
