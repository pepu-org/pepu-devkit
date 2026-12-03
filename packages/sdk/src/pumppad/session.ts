import type { Address, Hex } from "viem";
import { toFunctionSelector, toFunctionSignature } from "viem";
import type { AbiFunction } from "viem";

import type { KernelSessionCall } from "../session/scope.js";
import { pumppadAbi, pumppadRouterAbi } from "./abi.js";

/**
 * Session-key scope for Pumppad v3, as plain data for `buildKernelSessionPolicies` (`@pepu-chain/sdk/session/kernel`).
 * Pure: no ZeroDev import here.
 *
 * Allowed: `PumppadRouter.buy` (value-capped) and `PumppadRouter.sell` (no value). Optionally `Pumppad.launch`
 * (value-capped, `allowLaunch: true`). Nothing else: no approvals (every PumpToken reports an infinite allowance for the
 * router, so sells need no approve), no claims, no transfers. `launchSponsored` is left out on purpose (a voucher is bound
 * to the creator's own signature flow); `bond` and `alignStep` are permissionless and need no session.
 *
 * Bounds: the call policy cannot inspect the dynamic `launch` tuple, so the `valueLimit` and the session expiry are the
 * bounds.
 *
 * @example
 * const policies = buildKernelSessionPolicies({
 *   calls: buildPumppadSessionCalls({ router, maxTradeValue: parseEther("25000") }),
 *   validUntil: Math.floor(Date.now() / 1000) + 86_400,
 * });
 */
export function buildPumppadSessionCalls(p: {
  router: Address;
  /** Max native value per `buy` call (default 25,000 PEPU). */
  maxTradeValue?: bigint;
  /** Opt in to `Pumppad.launch` through the session; needs `pumppad`. */
  allowLaunch?: boolean;
  pumppad?: Address;
  /** Max native value per `launch` call: the live launch fee (`readLaunchFee`) plus the largest initial buy you allow. Required with `allowLaunch`: it depends on an on-chain setting, so there is no default. */
  maxLaunchValue?: bigint;
}): KernelSessionCall[] {
  const tradeValue = p.maxTradeValue ?? 25_000n * 10n ** 18n;
  const routerAbi = pumppadRouterAbi as unknown as KernelSessionCall["abi"];
  const calls: KernelSessionCall[] = [
    { target: p.router, abi: routerAbi, functionName: "buy", valueLimit: tradeValue },
    { target: p.router, abi: routerAbi, functionName: "sell" },
  ];
  if (p.allowLaunch === true) {
    if (!p.pumppad) throw new TypeError("allowLaunch needs the pumppad address.");
    if (p.maxLaunchValue === undefined) throw new TypeError("allowLaunch needs maxLaunchValue: the launch fee is a live on-chain setting (readLaunchFee) plus the initial buy you allow.");
    calls.unshift({
      target: p.pumppad,
      abi: pumppadAbi as unknown as KernelSessionCall["abi"],
      functionName: "launch",
      valueLimit: p.maxLaunchValue,
    });
  }
  return calls;
}

function selectorOf(abi: readonly unknown[], name: string): Hex {
  const fn = (abi as readonly AbiFunction[]).find((i) => i.type === "function" && i.name === name);
  if (!fn) throw new Error(`ABI has no function ${name}`);
  return toFunctionSelector(fn);
}

/** The selectors a Pumppad session or paymaster allowlist deals with. */
export const PUMPPAD_SELECTORS = {
  launch: selectorOf(pumppadAbi, "launch"),
  launchSponsored: selectorOf(pumppadAbi, "launchSponsored"),
  claimCreatorFees: selectorOf(pumppadAbi, "claimCreatorFees"),
  bond: selectorOf(pumppadAbi, "bond"),
  alignStep: selectorOf(pumppadAbi, "alignStep"),
  buy: selectorOf(pumppadRouterAbi, "buy"),
  sell: selectorOf(pumppadRouterAbi, "sell"),
} as const;

const ROUTER_FUNCTIONS = new Set<keyof typeof PUMPPAD_SELECTORS>(["buy", "sell"]);

/** Human-readable signature of one function, for consent screens (`buy(address,uint256,address,uint256)`). */
export function pumppadSignature(name: keyof typeof PUMPPAD_SELECTORS): string {
  const abi = ROUTER_FUNCTIONS.has(name) ? pumppadRouterAbi : pumppadAbi;
  const fn = (abi as readonly AbiFunction[]).find((i) => i.type === "function" && i.name === name);
  if (!fn) throw new Error(`ABI has no function ${name}`);
  return toFunctionSignature(fn).replace(/^function /, "");
}

/**
 * Paymaster policy-service constants for Pumppad. The service is destination-only: add `destinations` to
 * `config/allowlist.json` and to the Pumppad app's `allowedDestinations` in `config/apps.json`. Selectors are enforced on
 * chain by the call policy, not by the service (they are listed here for the audit trail).
 *
 * Sponsorship pays gas only: the PEPU being spent must already sit in the account. Size per-user spend caps above
 * `SESSION_GAS_RESERVATION_PEPU` (`@pepu-chain/sdk/session/kernel`).
 */
export function pumppadPaymasterAllowlist(p: { pumppad: Address; router: Address }): {
  destinations: Address[];
  entries: Record<string, string>;
  selectors: Record<Address, Hex[]>;
} {
  return {
    destinations: [p.pumppad, p.router],
    entries: {
      [p.pumppad]: "Pumppad v3. launch, launchSponsored, claims and bonding; the owner (timelock) can only pause new launches and change bounded parameters; user funds are never movable by an admin.",
      [p.router]: "PumppadRouter. buy and sell only; immutable, ownerless, stateless between calls, holds no funds.",
    },
    selectors: {
      [p.pumppad]: [PUMPPAD_SELECTORS.launch, PUMPPAD_SELECTORS.launchSponsored, PUMPPAD_SELECTORS.claimCreatorFees, PUMPPAD_SELECTORS.bond, PUMPPAD_SELECTORS.alignStep],
      [p.router]: [PUMPPAD_SELECTORS.buy, PUMPPAD_SELECTORS.sell],
    },
  };
}
