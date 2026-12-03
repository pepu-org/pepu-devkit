/**
 * Bonding-curve math, a bit-exact BigInt mirror of `CurveMath.sol` and the Pumppad v3 quote paths (SPEC section 2).
 * Pure: no RPC, no clock (callers pass `elapsedSeconds`). Constant product with virtual reserves, native PEPU in.
 *
 * Notation (wei): S supply, Tc tokens sold along the curve, Tl = S - Tc tokens reserved for the V3 pool, G the net PEPU
 * (after fees) that triggers bonding. Virtual reserves X0 (PEPU) and Y0 (tokens), k = X0 * Y0. The curve ends at the
 * price G / Tl, which is the price the Uniswap V3 pool is seeded at, so there is no price jump at bonding.
 */

/** Every PumpToken has a fixed supply of 1,000,000,000 tokens (18 decimals). */
export const PUMPPAD_TOTAL_SUPPLY = 1_000_000_000n * 10n ** 18n;
/*
 * Settable parameters (launch fee, bonding target, curve tokens, fees, snipe and max-buy settings) are NOT constants here:
 * they live in `LaunchConfig` and change through the timelock. Read them with `readLaunchConfig` (or per token from
 * `tokenState`) and pass them to the helpers below.
 */
/** The V3 fee tier of the pool a token bonds into (1%, tick spacing 200), full range. */
export const PUMPPAD_POOL_FEE = 10_000;
export const BPS = 10_000n;

/** Fee parameters as `LaunchConfig.feeParams()` returns them. Read them live with `readLaunchConfig`. */
export interface PumppadFeeParams {
  baseFeeBps: number;
  creatorBps: number;
  protocolBps: number;
  referrerBps: number;
  protocolBurnBps: number;
  snipeStartBps: number;
  snipeDuration: number;
  maxBuyWindow: number;
  maxBuyBps: number;
  maxInitialBuyBps: number;
}

/** The curve a token snapshots at launch (`Launched` event / `tokenState`). */
export interface CurveParams {
  /** X0 */
  virtualPepu0: bigint;
  /** Y0 */
  virtualTokens0: bigint;
  /** G, net PEPU that triggers bonding */
  targetPepu: bigint;
  /** Tc */
  curveTokens: bigint;
  /** Tl */
  lpTokens: bigint;
}

/** The mutable part of a token: net PEPU in the curve and tokens sold along it. */
export interface CurveState {
  realPepu: bigint;
  tokensSold: bigint;
}

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

/**
 * `CurveMath.derive`: virtual reserves for a target, curve tokens and V3 tokens (`Tl = supply - curveTokens`).
 * Requires `Tc > Tl`. Throws a `RangeError` where the contract reverts with `CurveNotSolvable`.
 *
 * @example
 * const { targetPepu, curveTokens } = await readLaunchConfig(client, config); // live on-chain settings
 * const curve = deriveCurve(targetPepu, curveTokens);
 */
export function deriveCurve(targetPepu: bigint, curveTokens: bigint, supply: bigint = PUMPPAD_TOTAL_SUPPLY): CurveParams {
  const lpTokens = supply - curveTokens;
  if (curveTokens <= lpTokens || lpTokens <= 0n || targetPepu <= 0n) {
    throw new RangeError("Curve not solvable: needs curveTokens > supply - curveTokens > 0 and a positive target.");
  }
  const d = curveTokens - lpTokens;
  return { virtualPepu0: (targetPepu * lpTokens) / d, virtualTokens0: (curveTokens * curveTokens) / d, targetPepu, curveTokens, lpTokens };
}

/** The fee in bps at `elapsedSeconds` after launch: linear decay from the snipe start to the base fee (`CurveMath.feeBps`). */
export function curveFeeBps(
  elapsedSeconds: number,
  p: Pick<PumppadFeeParams, "baseFeeBps" | "snipeStartBps" | "snipeDuration">,
): number {
  const elapsed = Math.max(0, Math.floor(elapsedSeconds));
  if (p.snipeStartBps <= p.baseFeeBps || elapsed >= p.snipeDuration) return p.baseFeeBps;
  return p.baseFeeBps + Math.floor(((p.snipeStartBps - p.baseFeeBps) * (p.snipeDuration - elapsed)) / p.snipeDuration);
}

/** `CurveMath.tokensOut`: tokens for `net` PEPU (after fees), rounded in the pool's favour, never above what is left. */
export function curveTokensOut(c: CurveParams, s: CurveState, net: bigint): bigint {
  const x = c.virtualPepu0 + s.realPepu;
  const y = c.virtualTokens0 - s.tokensSold;
  const k = c.virtualPepu0 * c.virtualTokens0;
  const yNew = ceilDiv(k, x + net);
  let out = y > yNew ? y - yNew : 0n;
  const remaining = c.curveTokens - s.tokensSold;
  if (out > remaining) out = remaining;
  return out;
}

/** `CurveMath.pepuOut`: gross PEPU (before the sell fee) for `amount` tokens, rounded in the pool's favour, never above the real reserve. */
export function curvePepuOut(c: CurveParams, s: CurveState, amount: bigint): bigint {
  const x = c.virtualPepu0 + s.realPepu;
  const y = c.virtualTokens0 - s.tokensSold;
  const k = c.virtualPepu0 * c.virtualTokens0;
  const xNew = ceilDiv(k, y + amount);
  let out = x > xNew ? x - xNew : 0n;
  if (out > s.realPepu) out = s.realPepu;
  return out;
}

export interface BuyQuote {
  /** PEPU actually spent (at most the value sent). */
  gross: bigint;
  fee: bigint;
  /** Net PEPU that enters the curve. */
  net: bigint;
  tokensOut: bigint;
  /** Excess `value` the contract sends back (non-zero only on the buy that fills the curve). */
  refund: bigint;
  feeBps: number;
  /** True when this buy fills the curve and triggers bonding. */
  completes: boolean;
}

/**
 * `Pumppad.quoteBuy`: spend `value` PEPU. `feeBps` is the live fee (`curveFeeBps`, or the base fee for the creator's
 * initial buy). A buy that would overfill is clipped to the room left and the excess is refunded.
 */
export function quoteCurveBuy(c: CurveParams, s: CurveState, value: bigint, feeBps: number): BuyQuote {
  if (value < 0n) throw new RangeError("value must not be negative.");
  const bps = BigInt(feeBps);
  const fee = ceilDiv(value * bps, BPS);
  const net = value - fee;
  const room = c.targetPepu - s.realPepu;
  if (net >= room) {
    let gross = ceilDiv(room * BPS, BPS - bps);
    if (gross > value) gross = value;
    return { gross, fee: gross - room, net: room, tokensOut: c.curveTokens - s.tokensSold, refund: value - gross, feeBps, completes: true };
  }
  return { gross: value, fee, net, tokensOut: curveTokensOut(c, s, net), refund: 0n, feeBps, completes: false };
}

export interface SellQuote {
  /** PEPU the seller receives (gross minus fee). */
  pepuToUser: bigint;
  gross: bigint;
  fee: bigint;
  feeBps: number;
}

/** `Pumppad.quoteSell`. Throws when `amount` exceeds the tokens sold along the curve (the contract reverts `AmountExceedsSold`). */
export function quoteCurveSell(c: CurveParams, s: CurveState, amount: bigint, feeBps: number): SellQuote {
  if (amount > s.tokensSold) throw new RangeError("amount exceeds the tokens sold along the curve.");
  const gross = curvePepuOut(c, s, amount);
  const fee = ceilDiv(gross * BigInt(feeBps), BPS);
  return { pepuToUser: gross - fee, gross, fee, feeBps };
}

/** Minimum out for a slippage tolerance in bps (`amount * (10000 - slippage) / 10000`, rounded down). */
export function minOutWithSlippage(amount: bigint, slippageBps: number): bigint {
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 10_000) {
    throw new RangeError("slippageBps must be an integer from 0 to 10000.");
  }
  return (amount * (BPS - BigInt(slippageBps))) / BPS;
}

export interface FeeSplit {
  creator: bigint;
  referrer: bigint;
  /** Goes to the treasury bucket. */
  treasury: bigint;
  /** Goes to the burn bucket: the burned part of the protocol share plus the whole anti-snipe surcharge. */
  burn: bigint;
}

/**
 * `Pumppad._accrue`: how a trading `fee` taken at `feeBps` is split. The part up to the base fee goes creator / protocol /
 * referrer (no referrer: the share moves to protocol); the anti-snipe surcharge above the base fee is burned.
 */
export function splitTradeFee(fee: bigint, feeBps: number, hasReferrer: boolean, p: PumppadFeeParams): FeeSplit {
  if (fee === 0n) return { creator: 0n, referrer: 0n, treasury: 0n, burn: 0n };
  let base = feeBps === 0 ? 0n : (fee * BigInt(p.baseFeeBps)) / BigInt(feeBps);
  if (base > fee) base = fee;
  const surcharge = fee - base;
  const creator = (base * BigInt(p.creatorBps)) / BPS;
  const referrer = hasReferrer ? (base * BigInt(p.referrerBps)) / BPS : 0n;
  const protocol = base - creator - referrer;
  const protocolBurn = (protocol * BigInt(p.protocolBurnBps)) / BPS;
  return { creator, referrer, treasury: protocol - protocolBurn, burn: protocolBurn + surcharge };
}

/** Spot price in PEPU wei per whole token: `(X0 + realPepu) / (Y0 - tokensSold)`, scaled by 1e18. */
export function curveSpotPrice(c: CurveParams, s: CurveState): bigint {
  const y = c.virtualTokens0 - s.tokensSold;
  if (y <= 0n) throw new RangeError("The curve has no tokens left.");
  return ((c.virtualPepu0 + s.realPepu) * 10n ** 18n) / y;
}

/** The price the curve starts at and the price it ends at (the V3 pool's initial price), PEPU wei per whole token. */
export function curvePriceRange(c: CurveParams): { start: bigint; end: bigint; multiple: number } {
  const start = curveSpotPrice(c, { realPepu: 0n, tokensSold: 0n });
  const end = (c.targetPepu * 10n ** 18n) / c.lpTokens;
  return { start, end, multiple: Number((end * 10_000n) / start) / 10_000 };
}

/** Fully diluted market cap in PEPU wei at a spot price (`price * supply / 1e18`). */
export function marketCapPepu(priceWeiPerToken: bigint, supply: bigint = PUMPPAD_TOTAL_SUPPLY): bigint {
  return (priceWeiPerToken * supply) / 10n ** 18n;
}

export interface BondingProgress {
  netPepu: bigint;
  targetPepu: bigint;
  /** 0 to 10000, rounded down, so it only reads 10000 once the curve is full. */
  progressBps: number;
  /** 0 to 1 (progressBps / 10000). */
  progress: number;
  remainingPepu: bigint;
  /** PEPU to send in one buy to fill the curve at `feeBps` (gross, including the fee); the excess is refunded. */
  grossToFill: bigint;
  /** The curve is full and the pool is not created yet (a deferred bond). */
  full: boolean;
  bonded: boolean;
}

/**
 * Bonding progress of one token: `realPepu / targetPepu`. After bonding `realPepu` is zero on chain, so pass
 * `bonded: true` and the result reads 100%.
 */
export function bondingProgress(p: { realPepu: bigint; targetPepu: bigint; bonded?: boolean; feeBps: number }): BondingProgress {
  const bonded = p.bonded === true;
  const netPepu = bonded || p.realPepu > p.targetPepu ? p.targetPepu : p.realPepu;
  const progressBps = p.targetPepu === 0n ? 0 : Number((netPepu * BPS) / p.targetPepu);
  const remainingPepu = p.targetPepu - netPepu;
  const feeBps = BigInt(p.feeBps);
  return {
    netPepu,
    targetPepu: p.targetPepu,
    progressBps,
    progress: progressBps / 10_000,
    remainingPepu,
    grossToFill: remainingPepu === 0n ? 0n : ceilDiv(remainingPepu * BPS, BPS - feeBps),
    full: !bonded && remainingPepu === 0n,
    bonded,
  };
}

export interface SnipeWindow {
  /** The fee that applies to a trade now, in bps. */
  feeBps: number;
  /** Seconds until the fee reaches the base fee (0 once it has). */
  snipeSecondsLeft: number;
  /** True while the per-transaction max-buy cap applies. */
  maxBuyActive: boolean;
  /** Seconds until the cap ends (0 once it has). */
  maxBuySecondsLeft: number;
  /** The most tokens a single (non-initial) buy may return while the cap applies. */
  maxBuyTokens: bigint;
}

/** The anti-snipe state of a token `elapsedSeconds` after launch: the decaying fee and the max-buy window (SPEC 3.3). */
export function snipeWindow(
  elapsedSeconds: number,
  p: PumppadFeeParams,
  supply: bigint = PUMPPAD_TOTAL_SUPPLY,
): SnipeWindow {
  const e = Math.max(0, Math.floor(elapsedSeconds));
  return {
    feeBps: curveFeeBps(e, p),
    snipeSecondsLeft: e >= p.snipeDuration || p.snipeStartBps <= p.baseFeeBps ? 0 : p.snipeDuration - e,
    maxBuyActive: e < p.maxBuyWindow,
    maxBuySecondsLeft: Math.max(0, p.maxBuyWindow - e),
    maxBuyTokens: (supply * BigInt(p.maxBuyBps)) / BPS,
  };
}
