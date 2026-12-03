import { encodeFunctionData, toHex } from "viem";
import type { Address, Hex } from "viem";

import { liquidityLockerAbi, pumppadAbi, pumppadRouterAbi } from "./abi.js";

/** An unsigned transaction request: send `data` to `to` with `value` wei of native PEPU. */
export interface PreparedCall {
  to: Address;
  data: Hex;
  value: bigint;
}

/** Limits the SDK enforces client-side so a launch does not revert for a silly reason (UTF-8 bytes). */
export const PUMPPAD_LIMITS = { nameBytes: 64, symbolBytes: 16, metadataUriBytes: 512 } as const;

const ZERO_ADDRESS: Address = "0x0000000000000000000000000000000000000000";

/** The `Pumppad.LaunchParams` struct. */
export interface PumppadLaunchParams {
  name: string;
  symbol: string;
  /** Token metadata JSON URL (for example from the growth service `POST /metadata`). */
  metadataURI: string;
  /** Creator-chosen CREATE2 salt (`Pumppad.predictToken(creator, salt, name, symbol)` gives the address). */
  salt: Hex;
}

/** The EIP-712 sponsor voucher fields (see `voucherTypedData`). */
export interface PumppadVoucher {
  creator: Address;
  nonce: bigint;
  /** Unix seconds, inclusive. */
  expiry: bigint;
  campaignId: bigint;
  /** Must be at least `LaunchConfig.launchFee()` at redemption. */
  maxLaunchFee: bigint;
}

const byteLength = (s: string): number => new TextEncoder().encode(s).length;

/** Throws a `RangeError` naming the first launch parameter the SDK would refuse. */
export function validateLaunchParams(p: PumppadLaunchParams): void {
  if (p.name.length === 0 || byteLength(p.name) > PUMPPAD_LIMITS.nameBytes) {
    throw new RangeError(`name must be 1 to ${PUMPPAD_LIMITS.nameBytes} bytes.`);
  }
  if (p.symbol.length === 0 || byteLength(p.symbol) > PUMPPAD_LIMITS.symbolBytes) {
    throw new RangeError(`symbol must be 1 to ${PUMPPAD_LIMITS.symbolBytes} bytes.`);
  }
  if (byteLength(p.metadataURI) > PUMPPAD_LIMITS.metadataUriBytes) {
    throw new RangeError(`metadataURI must be at most ${PUMPPAD_LIMITS.metadataUriBytes} bytes.`);
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(p.salt)) throw new RangeError("salt must be a 32-byte hex string.");
}

/** A random 32-byte salt for the CREATE2 token address (uses Web Crypto). */
export function randomLaunchSalt(): Hex {
  return toHex(globalThis.crypto.getRandomValues(new Uint8Array(32)));
}

const launchTuple = (p: PumppadLaunchParams) => ({ name: p.name, symbol: p.symbol, metadataURI: p.metadataURI, salt: p.salt });

/**
 * `Pumppad.launch(params)`: pays the launch fee (burned) from `value`; whatever `value` carries above the fee is the
 * creator's initial buy (capped at the live `maxInitialBuyBps` of supply, at the base fee). `value` is
 * `launchFee + initialBuyPepu`; read the fee live with `readLaunchFee` / `LaunchConfig.launchFee()` (it is owner-settable). The creator is the
 * sender.
 *
 * @example
 * const call = buildLaunchCall({ pumppad, launchFee, params, initialBuyPepu: 0n });
 */
export function buildLaunchCall(p: { pumppad: Address; launchFee: bigint; params: PumppadLaunchParams; initialBuyPepu?: bigint }): PreparedCall {
  validateLaunchParams(p.params);
  const initial = p.initialBuyPepu ?? 0n;
  if (p.launchFee < 0n || initial < 0n) throw new RangeError("launchFee and initialBuyPepu must not be negative.");
  return {
    to: p.pumppad,
    data: encodeFunctionData({ abi: pumppadAbi, functionName: "launch", args: [launchTuple(p.params)] }),
    value: p.launchFee + initial,
  };
}

/**
 * `Pumppad.launchSponsored(params, voucher, signature)`: the SponsorPool pays (burns) the launch fee, so `value` is only
 * the optional initial buy. The sender must equal `voucher.creator`.
 */
export function buildSponsoredLaunchCall(p: {
  pumppad: Address;
  params: PumppadLaunchParams;
  voucher: PumppadVoucher;
  /** 65-byte `r || s || v` signature from the growth service. */
  signature: Hex;
  initialBuyPepu?: bigint;
}): PreparedCall {
  validateLaunchParams(p.params);
  const initial = p.initialBuyPepu ?? 0n;
  if (initial < 0n) throw new RangeError("initialBuyPepu must not be negative.");
  return {
    to: p.pumppad,
    data: encodeFunctionData({
      abi: pumppadAbi,
      functionName: "launchSponsored",
      args: [
        launchTuple(p.params),
        {
          creator: p.voucher.creator,
          nonce: p.voucher.nonce,
          expiry: p.voucher.expiry,
          campaignId: p.voucher.campaignId,
          maxLaunchFee: p.voucher.maxLaunchFee,
        },
        p.signature,
      ],
    }),
    value: initial,
  };
}

/** Unix-seconds deadline `seconds` from now (default 10 minutes), for router calls. */
export function deadlineIn(seconds = 600, nowMs: number = Date.now()): bigint {
  return BigInt(Math.floor(nowMs / 1000) + seconds);
}

/**
 * `PumppadRouter.buy(token, minOut, referrer, deadline)`: spend `pepuIn` (sent as `value`), tokens go to the sender.
 * `referrer` earns 20% of the pre-bonding trading fee (pass nothing for none; a self-referral earns nothing). The buy
 * that fills the curve refunds the excess `value` and bonds the token in the same transaction.
 */
export function buildBuyCall(p: { router: Address; token: Address; pepuIn: bigint; minTokensOut: bigint; referrer?: Address; deadline: bigint }): PreparedCall {
  if (p.pepuIn <= 0n) throw new RangeError("pepuIn must be greater than 0.");
  return {
    to: p.router,
    data: encodeFunctionData({ abi: pumppadRouterAbi, functionName: "buy", args: [p.token, p.minTokensOut, p.referrer ?? ZERO_ADDRESS, p.deadline] }),
    value: p.pepuIn,
  };
}

/**
 * `PumppadRouter.sell(token, amount, minOut, referrer, deadline)`: sell `tokensIn` tokens, PEPU goes to the sender. No
 * approval is needed (every PumpToken reports an infinite allowance for the router) and no value is sent.
 */
export function buildSellCall(p: { router: Address; token: Address; tokensIn: bigint; minPepuOut: bigint; referrer?: Address; deadline: bigint }): PreparedCall {
  if (p.tokensIn <= 0n) throw new RangeError("tokensIn must be greater than 0.");
  return {
    to: p.router,
    data: encodeFunctionData({ abi: pumppadRouterAbi, functionName: "sell", args: [p.token, p.tokensIn, p.minPepuOut, p.referrer ?? ZERO_ADDRESS, p.deadline] }),
    value: 0n,
  };
}

/** `Pumppad.claimCreatorFees(token, to)`: the token's creator claims accrued fees (PEPU) to `to`. Only the creator can call it. */
export function buildClaimCreatorFeesCall(p: { pumppad: Address; token: Address; to: Address }): PreparedCall {
  return { to: p.pumppad, data: encodeFunctionData({ abi: pumppadAbi, functionName: "claimCreatorFees", args: [p.token, p.to] }), value: 0n };
}

/** `Pumppad.claimReferrerFees(to)`: a referrer claims its own accrued PEPU to `to`. */
export function buildClaimReferrerFeesCall(p: { pumppad: Address; to: Address }): PreparedCall {
  return { to: p.pumppad, data: encodeFunctionData({ abi: pumppadAbi, functionName: "claimReferrerFees", args: [p.to] }), value: 0n };
}

/** `Pumppad.proposeCreator(token, newCreator)`: step one of the two-step creator transfer (the creator calls it). */
export function buildProposeCreatorCall(p: { pumppad: Address; token: Address; newCreator: Address }): PreparedCall {
  return { to: p.pumppad, data: encodeFunctionData({ abi: pumppadAbi, functionName: "proposeCreator", args: [p.token, p.newCreator] }), value: 0n };
}

/** `Pumppad.acceptCreator(token)`: step two, called by the proposed creator. */
export function buildAcceptCreatorCall(p: { pumppad: Address; token: Address }): PreparedCall {
  return { to: p.pumppad, data: encodeFunctionData({ abi: pumppadAbi, functionName: "acceptCreator", args: [p.token] }), value: 0n };
}

/**
 * `Pumppad.bond(token)`: permissionless. The buy that fills the curve bonds atomically; call this only when that failed
 * softly (`BondFailed`) or the curve is full and the token is not bonded yet. It reverts `NotAligned` when the V3 pool was
 * poisoned with many initialized ticks: call `buildAlignStepCall` until it returns true, then `bond` again.
 */
export function buildBondCall(p: { pumppad: Address; token: Address }): PreparedCall {
  return { to: p.pumppad, data: encodeFunctionData({ abi: pumppadAbi, functionName: "bond", args: [p.token] }), value: 0n };
}

/** Default and maximum price movement of one `alignStep` (and of the alignment inside `bond`), in ticks. */
export const PUMPPAD_ALIGN_MAX_TICKS = 20_000n;

/**
 * `Pumppad.alignStep(token, maxTicks)`: permissionless, bounded (about 3.6M gas at the default 20,000 ticks). Returns
 * true (via `eth_call`) once the V3 pool price equals the curve's end price; then call `bond`. Reverts
 * `AlignBudgetExhausted` when the wall is deeper than the alignment cap.
 */
export function buildAlignStepCall(p: { pumppad: Address; token: Address; maxTicks?: bigint }): PreparedCall {
  const maxTicks = p.maxTicks ?? PUMPPAD_ALIGN_MAX_TICKS;
  if (maxTicks <= 0n) throw new RangeError("maxTicks must be greater than 0.");
  return { to: p.pumppad, data: encodeFunctionData({ abi: pumppadAbi, functionName: "alignStep", args: [p.token, maxTicks] }), value: 0n };
}

/** `Pumppad.flushProtocol()`: permissionless; pays the burn bucket to the BurnSink and the treasury bucket to the treasury. */
export function buildFlushProtocolCall(p: { pumppad: Address }): PreparedCall {
  return { to: p.pumppad, data: encodeFunctionData({ abi: pumppadAbi, functionName: "flushProtocol" }), value: 0n };
}

/**
 * `LiquidityLocker.collect(tokenId)`: permissionless. Collects the swap fees of a bonded token's locked V3 position
 * (`positionId` from the `Bonded` event or `tokenState`) and routes them to the treasury / burn. The position itself can
 * never be moved or reduced.
 */
export function buildCollectLpFeesCall(p: { locker: Address; positionId: bigint }): PreparedCall {
  return { to: p.locker, data: encodeFunctionData({ abi: liquidityLockerAbi, functionName: "collect", args: [p.positionId] }), value: 0n };
}

/** `LiquidityLocker.releasePepu()`: pays out PEPU that was deferred because the treasury could not receive it. Permissionless. */
export function buildReleasePepuCall(p: { locker: Address }): PreparedCall {
  return { to: p.locker, data: encodeFunctionData({ abi: liquidityLockerAbi, functionName: "releasePepu" }), value: 0n };
}

/** `LiquidityLocker.releaseToken(token)`: pays out deferred token-side fees. Permissionless. */
export function buildReleaseTokenCall(p: { locker: Address; token: Address }): PreparedCall {
  return { to: p.locker, data: encodeFunctionData({ abi: liquidityLockerAbi, functionName: "releaseToken", args: [p.token] }), value: 0n };
}

/**
 * Agent attribution for "AI-agent launches". It is off-chain: the growth service stores it when you send the
 * `x-pepu-agent` header (or `agent` field) on `/share/intent` and `/metadata`, and adds a "Launched by" attribute to
 * the metadata JSON. Nothing about it goes on chain.
 */
export const AGENT_HEADER = "x-pepu-agent" as const;

export function buildAgentAttribution(agent: { name: string; version?: string }): {
  value: string;
  header: { "x-pepu-agent": string };
  metadataAttribute: { trait_type: "Launched by"; value: string };
} {
  const name = agent.name.trim();
  const version = agent.version?.trim();
  const value = version ? `${name}/${version}` : name;
  // Same rule as the growth service (parseAgent), so a value accepted here is accepted there.
  if (!/^[A-Za-z0-9._:/ -]{1,64}$/.test(value)) {
    throw new RangeError("agent must be 1 to 64 characters from [A-Za-z0-9._:/ -] (name/version).");
  }
  return { value, header: { "x-pepu-agent": value }, metadataAttribute: { trait_type: "Launched by", value } };
}
