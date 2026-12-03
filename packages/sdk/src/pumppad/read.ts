import type { Address, PublicClient } from "viem";

import { launchConfigAbi, pumpTokenAbi, pumppadAbi, sponsorPoolAbi } from "./abi.js";
import { bondingProgress, curveSpotPrice, marketCapPepu, minOutWithSlippage, snipeWindow } from "./curve.js";
import type { BondingProgress, CurveParams, PumppadFeeParams, SnipeWindow } from "./curve.js";

/** `Pumppad.tokenState(token)` with named fields. `launchedAt` is unix seconds. */
export interface PumppadTokenState {
  creator: Address;
  launchedAt: number;
  bonded: boolean;
  /** Net PEPU in the curve (zero after bonding). */
  realPepu: bigint;
  tokensSold: bigint;
  virtualPepu0: bigint;
  virtualTokens0: bigint;
  targetPepu: bigint;
  curveTokens: bigint;
  lpTokens: bigint;
  /** Tokens / PEPU moved by alignment steps while a deferred bond waits. */
  alignSold: bigint;
  alignPepu: bigint;
  /** Unclaimed creator fees (PEPU wei). */
  creatorFees: bigint;
  /** The locked V3 position NFT id (zero until bonded). */
  positionId: bigint;
}

export type PumppadReadClient = Pick<PublicClient, "readContract" | "getBlock">;

/** True when the token was launched through this Pumppad (`creator != 0`). */
export function isLaunchedToken(s: PumppadTokenState): boolean {
  return /[1-9a-fA-F]/.test(s.creator.slice(2));
}

/**
 * Reads `Pumppad.tokenState(token)`. A token this Pumppad never launched returns `creator == 0x0`; check with
 * `isLaunchedToken`.
 */
export async function readTokenState(client: Pick<PublicClient, "readContract">, pumppad: Address, token: Address): Promise<PumppadTokenState> {
  const s = await client.readContract({ address: pumppad, abi: pumppadAbi, functionName: "tokenState", args: [token] });
  return {
    creator: s.creator,
    launchedAt: Number(s.launchedAt),
    bonded: s.bonded,
    realPepu: s.realPepu,
    tokensSold: s.tokensSold,
    virtualPepu0: s.virtualPepu0,
    virtualTokens0: s.virtualTokens0,
    targetPepu: s.targetPepu,
    curveTokens: s.curveTokens,
    lpTokens: s.lpTokens,
    alignSold: s.alignSold,
    alignPepu: s.alignPepu,
    creatorFees: s.creatorFees,
    positionId: s.positionId,
  };
}

/** The curve parameters a token snapshotted at launch, ready for the math in `curve.ts`. */
export function curveOf(s: PumppadTokenState): CurveParams {
  return { virtualPepu0: s.virtualPepu0, virtualTokens0: s.virtualTokens0, targetPepu: s.targetPepu, curveTokens: s.curveTokens, lpTokens: s.lpTokens };
}

/**
 * Where a token is in its life:
 * - `curve`: buys and sells run on the bonding curve.
 * - `bond-pending`: the curve is full but the pool was not created (the atomic bond failed softly, for example a front-run
 *   V3 pool that needs alignment). Sells stay open; anyone can call `alignStep` / `bond`.
 * - `bonded`: liquidity sits in a locked full-range 1% Uniswap V3 pool; trade it on PepuSwap.
 */
export type PumppadStage = "curve" | "bond-pending" | "bonded";

export function stageOf(s: Pick<PumppadTokenState, "bonded" | "realPepu" | "targetPepu">): PumppadStage {
  if (s.bonded) return "bonded";
  return s.realPepu >= s.targetPepu ? "bond-pending" : "curve";
}

/**
 * What `LaunchConfig` says now (reads only). Every field is a live, owner-settable on-chain parameter (changed through
 * the timelock), so never cache it as a constant: read it when you need it.
 */
export interface PumppadConfig {
  /** `launchFee()`: PEPU a creator pays per launch. */
  launchFee: bigint;
  /** `launchFeeBurnBps()`: share of the launch fee that is burned (the rest goes to the treasury). */
  launchFeeBurnBps: number;
  /** `curveSettings()[0]`: the bonding target a NEW launch snapshots (each token keeps its own, see `tokenState`). */
  targetPepu: bigint;
  /** `curveSettings()[1]`: tokens sold along the curve for a NEW launch. */
  curveTokens: bigint;
  treasury: Address;
  /** `lpFeePepuBurnBps()` / `lpFeeTokenBurnBps()`: how collected LP fees are split between treasury and burn. */
  lpFeePepuBurnBps: number;
  lpFeeTokenBurnBps: number;
  /** `bondSwapCapBps()`: cap on the alignment swap at bonding. */
  bondSwapCapBps: number;
  /** `feeParams()`: trading fee, fee split, snipe and max-buy settings. */
  fees: PumppadFeeParams;
}

/** Reads every `LaunchConfig` parameter in parallel. Rejects when any read fails: there is no fallback value. */
export async function readLaunchConfig(client: Pick<PublicClient, "readContract">, config: Address): Promise<PumppadConfig> {
  const r = (functionName: "launchFee" | "launchFeeBurnBps" | "lpFeePepuBurnBps" | "lpFeeTokenBurnBps" | "bondSwapCapBps") =>
    client.readContract({ address: config, abi: launchConfigAbi, functionName });
  const [launchFee, launchFeeBurnBps, curve, treasury, f, lpFeePepuBurnBps, lpFeeTokenBurnBps, bondSwapCapBps] = await Promise.all([
    r("launchFee"),
    r("launchFeeBurnBps"),
    client.readContract({ address: config, abi: launchConfigAbi, functionName: "curveSettings" }),
    client.readContract({ address: config, abi: launchConfigAbi, functionName: "treasury" }),
    client.readContract({ address: config, abi: launchConfigAbi, functionName: "feeParams" }),
    r("lpFeePepuBurnBps"),
    r("lpFeeTokenBurnBps"),
    r("bondSwapCapBps"),
  ]);
  return {
    launchFee,
    launchFeeBurnBps: Number(launchFeeBurnBps),
    targetPepu: curve[0],
    curveTokens: curve[1],
    treasury,
    lpFeePepuBurnBps: Number(lpFeePepuBurnBps),
    lpFeeTokenBurnBps: Number(lpFeeTokenBurnBps),
    bondSwapCapBps: Number(bondSwapCapBps),
    fees: {
      baseFeeBps: Number(f.baseFeeBps),
      creatorBps: Number(f.creatorBps),
      protocolBps: Number(f.protocolBps),
      referrerBps: Number(f.referrerBps),
      protocolBurnBps: Number(f.protocolBurnBps),
      snipeStartBps: Number(f.snipeStartBps),
      snipeDuration: Number(f.snipeDuration),
      maxBuyWindow: Number(f.maxBuyWindow),
      maxBuyBps: Number(f.maxBuyBps),
      maxInitialBuyBps: Number(f.maxInitialBuyBps),
    },
  };
}

/** `SponsorPool` settings (owner-settable): lifetime sponsored launches per creator and the daily budget in launches. */
export interface PumppadSponsorConfig {
  perAddressCap: bigint;
  dailyBudget: bigint;
}

/** Reads `SponsorPool.perAddressCap()` and `dailyBudget()` live. */
export async function readSponsorConfig(client: Pick<PublicClient, "readContract">, sponsorPool: Address): Promise<PumppadSponsorConfig> {
  const [perAddressCap, dailyBudget] = await Promise.all([
    client.readContract({ address: sponsorPool, abi: sponsorPoolAbi, functionName: "perAddressCap" }),
    client.readContract({ address: sponsorPool, abi: sponsorPoolAbi, functionName: "dailyBudget" }),
  ]);
  return { perAddressCap, dailyBudget };
}

/** The launch fee right now (`LaunchConfig.launchFee()`). */
export async function readLaunchFee(client: Pick<PublicClient, "readContract">, config: Address): Promise<bigint> {
  return client.readContract({ address: config, abi: launchConfigAbi, functionName: "launchFee" });
}

export interface OnChainBuyQuote {
  tokensOut: bigint;
  minTokensOut: bigint;
  gross: bigint;
  fee: bigint;
  net: bigint;
  refund: bigint;
  feeBps: number;
  completes: boolean;
}

/** `Pumppad.quoteBuy` (an `eth_call`, exact at the current block) with a slippage-derived minimum. */
export async function quoteBuy(p: { client: Pick<PublicClient, "readContract">; pumppad: Address; token: Address; pepuIn: bigint; slippageBps?: number; initialBuy?: boolean }): Promise<OnChainBuyQuote> {
  const q = await p.client.readContract({ address: p.pumppad, abi: pumppadAbi, functionName: "quoteBuy", args: [p.token, p.pepuIn, p.initialBuy === true] });
  return {
    tokensOut: q.tokensOut,
    minTokensOut: minOutWithSlippage(q.tokensOut, p.slippageBps ?? 100),
    gross: q.gross,
    fee: q.fee,
    net: q.net,
    refund: q.refund,
    feeBps: Number(q.bps),
    completes: q.completes,
  };
}

export interface OnChainSellQuote {
  pepuOut: bigint;
  minPepuOut: bigint;
  fee: bigint;
  feeBps: number;
}

/** `Pumppad.quoteSell` with a slippage-derived minimum. */
export async function quoteSell(p: { client: Pick<PublicClient, "readContract">; pumppad: Address; token: Address; tokensIn: bigint; slippageBps?: number }): Promise<OnChainSellQuote> {
  const [pepuToUser, fee, bps] = await p.client.readContract({ address: p.pumppad, abi: pumppadAbi, functionName: "quoteSell", args: [p.token, p.tokensIn] });
  return { pepuOut: pepuToUser, minPepuOut: minOutWithSlippage(pepuToUser, p.slippageBps ?? 100), fee, feeBps: Number(bps) };
}

/** Accrued, unclaimed referrer fees of an address (PEPU wei). */
export async function readReferrerFees(client: Pick<PublicClient, "readContract">, pumppad: Address, referrer: Address): Promise<bigint> {
  return client.readContract({ address: pumppad, abi: pumppadAbi, functionName: "referrerFees", args: [referrer] });
}

/** The V3 pool a token bonds into (predicted at launch, created at bonding). Safe to read before bonding. */
export async function readBondingPool(client: Pick<PublicClient, "readContract">, token: Address): Promise<Address> {
  return client.readContract({ address: token, abi: pumpTokenAbi, functionName: "bondingPool" });
}

export interface PumppadTokenInfo {
  token: Address;
  name: string;
  symbol: string;
  totalSupply: bigint;
  state: PumppadTokenState;
  curve: CurveParams;
  stage: PumppadStage;
  progress: BondingProgress;
  /** PEPU wei per whole token on the curve now (the last curve price after bonding). */
  priceWei: bigint;
  /** Fully diluted market cap in PEPU wei. */
  marketCapWei: bigint;
  /** The V3 pool the token trades on after bonding. */
  bondingPool: Address;
  /** Anti-snipe fee and max-buy status at `nowSeconds`. */
  snipe: SnipeWindow;
  /** The live fee, snipe and max-buy settings the numbers above were computed with. */
  fees: PumppadFeeParams;
  nowSeconds: number;
}

/**
 * Everything the token page needs from the chain, in one call (fee settings come live from LaunchConfig) (the fallback for a token the indexer has not seen yet):
 * name, symbol, creator state, curve parameters, stage, bonding progress, price, market cap and the anti-snipe window.
 * Returns `null` when the address was not launched through this Pumppad.
 */
export async function readTokenInfo(p: {
  client: PumppadReadClient;
  pumppad: Address;
  token: Address;
  /** The LaunchConfig address: the fee and snipe settings are read from it live. Required unless `fees` is given. */
  config?: Address;
  /** Fee settings you already read with `readLaunchConfig` (skips the config read). */
  fees?: PumppadFeeParams;
  nowSeconds?: number;
}): Promise<PumppadTokenInfo | null> {
  if (p.fees === undefined && p.config === undefined) {
    throw new TypeError("readTokenInfo needs `config` (the LaunchConfig address) or `fees` (from readLaunchConfig): fee and snipe settings are live on-chain values with no default.");
  }
  const state = await readTokenState(p.client, p.pumppad, p.token);
  if (!isLaunchedToken(state)) return null;
  const fees = p.fees ?? (await readLaunchConfig(p.client, p.config as Address)).fees;
  const [name, symbol, totalSupply, bondingPool, block] = await Promise.all([
    p.client.readContract({ address: p.token, abi: pumpTokenAbi, functionName: "name" }),
    p.client.readContract({ address: p.token, abi: pumpTokenAbi, functionName: "symbol" }),
    p.client.readContract({ address: p.token, abi: pumpTokenAbi, functionName: "totalSupply" }),
    p.client.readContract({ address: p.token, abi: pumpTokenAbi, functionName: "bondingPool" }),
    p.nowSeconds === undefined ? p.client.getBlock() : Promise.resolve(null),
  ]);
  const nowSeconds = p.nowSeconds ?? Number(block?.timestamp ?? BigInt(Math.floor(Date.now() / 1000)));
  const curve = curveOf(state);
  // after bonding `realPepu` is zero on chain; the curve ended full, so its last price is the price the pool was seeded at
  const priceWei = curveSpotPrice(curve, state.bonded ? { realPepu: curve.targetPepu, tokensSold: curve.curveTokens } : state);
  return {
    token: p.token,
    name,
    symbol,
    totalSupply,
    state,
    curve,
    stage: stageOf(state),
    progress: bondingProgress({ realPepu: state.realPepu, targetPepu: state.targetPepu, bonded: state.bonded, feeBps: fees.baseFeeBps }),
    priceWei,
    marketCapWei: marketCapPepu(priceWei),
    bondingPool,
    snipe: snipeWindow(nowSeconds - state.launchedAt, fees),
    fees,
    nowSeconds,
  };
}
