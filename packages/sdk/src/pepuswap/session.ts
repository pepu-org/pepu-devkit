import { toFunctionSelector } from "viem";
import type { Address } from "viem";

import { swapRouter02Abi } from "./abi.js";
import { pepuswapAddresses } from "./addresses.js";
import type { KernelSessionCall } from "../session/scope.js";

/** Selector of `SwapRouter02.multicall(uint256,bytes[])`: the one entry point every PepuSwap swap uses. */
export const SWAP_ROUTER02_MULTICALL_SELECTOR = toFunctionSelector("multicall(uint256,bytes[])");

const multicallWithDeadline = swapRouter02Abi.filter(
  (i) => i.type === "function" && i.name === "multicall",
);

/**
 * Session-key scope for PepuSwap trading, as plain data for
 * `buildKernelSessionPolicies` (`@pepu-chain/sdk/session/kernel`). Allows
 * `SwapRouter02.multicall(deadline, data)` only, with a per-call native value
 * cap. The token-to-router `approve` is a call on the token (a dynamic
 * target), so approve with an owner-signed operation, or only grant
 * native-PEPU-input sessions.
 */
export function buildPepuswapSessionCalls(p: { maxValuePerTrade: bigint; swapRouter02?: Address }): KernelSessionCall[] {
  return [
    {
      target: p.swapRouter02 ?? pepuswapAddresses.swapRouter02,
      abi: multicallWithDeadline as unknown as KernelSessionCall["abi"],
      functionName: "multicall",
      valueLimit: p.maxValuePerTrade,
    },
  ];
}

/** Paymaster policy-service destinations for PepuSwap trading: the SwapRouter02 (swaps) and the position manager (liquidity). */
export function pepuswapPaymasterDestinations(p: { liquidity?: boolean } = {}): Address[] {
  return p.liquidity === true ? [pepuswapAddresses.swapRouter02, pepuswapAddresses.positionManager] : [pepuswapAddresses.swapRouter02];
}
