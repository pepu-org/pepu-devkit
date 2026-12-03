import { decodeFunctionData, getAddress, parseEther, recoverTypedDataAddress, toFunctionSelector } from "viem";
import type { Address, Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it, vi } from "vitest";

import { pepuMainnet } from "../../src/chains.js";
import {
  AGENT_HEADER,
  PUMPPAD_ALIGN_MAX_TICKS,
  PUMPPAD_LIMITS,
  PUMPPAD_SELECTORS,
  PUMPPAD_TOTAL_SUPPLY,
  PepuNotDeployedError,
  PepuServiceError,
  VOUCHER_TYPES,
  bonderAbi,
  bondingProgress,
  buildAcceptCreatorCall,
  buildAgentAttribution,
  buildAlignStepCall,
  buildBondCall,
  buildBuyCall,
  buildClaimCreatorFeesCall,
  buildClaimReferrerFeesCall,
  buildCollectLpFeesCall,
  buildFlushProtocolCall,
  buildLaunchCall,
  buildProposeCreatorCall,
  buildPumppadSessionCalls,
  buildReleasePepuCall,
  buildReleaseTokenCall,
  buildSellCall,
  buildSponsoredLaunchCall,
  burnSinkAbi,
  createGrowthClient,
  createIndexerClient,
  curveFeeBps,
  curveOf,
  curvePepuOut,
  curvePriceRange,
  curveSpotPrice,
  curveTokensOut,
  deadlineIn,
  deriveCurve,
  isLaunchedToken,
  isPumppadDeployed,
  launchConfigAbi,
  liquidityLockerAbi,
  marketCapPepu,
  minOutWithSlippage,
  missingPumppadContracts,
  parseVoucher,
  pumpTokenAbi,
  pumppadAbi,
  pumppadAddresses,
  pumppadPaymasterAllowlist,
  pumppadRouterAbi,
  pumppadSignature,
  quoteBuy,
  quoteCurveBuy,
  quoteCurveSell,
  quoteSell,
  randomLaunchSalt,
  readLaunchConfig,
  readSponsorConfig,
  readTokenInfo,
  readTokenState,
  requirePumppadAddresses,
  resolvePumppadAddresses,
  resolveServiceUrls,
  snipeWindow,
  splitTradeFee,
  sponsorPoolAbi,
  stageOf,
  tokenFactoryAbi,
  validateLaunchParams,
  voucherDigest,
  voucherTypedData,
} from "../../src/pumppad/index.js";
import type { PumppadLaunchParams } from "../../src/pumppad/index.js";
import { describeKernelSessionScope } from "../../src/session/scope.js";

const A = (n: number): Address => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const names = (abi: readonly { type: string; name?: string }[], type: string) => abi.filter((i) => i.type === type).map((i) => i.name);
const TOKEN = A(0xabc);
const E18 = 10n ** 18n;
const ZERO = "0x0000000000000000000000000000000000000000";
const SALT = ("0x" + "11".repeat(32)) as Hex;
const params: PumppadLaunchParams = { name: "Pepe Rocket", symbol: "PRKT", metadataURI: "https://growth.example/metadata/abc", salt: SALT };

describe("registry", () => {
  it("has the mainnet deployment, undefined books elsewhere, a clear guard and env / override hooks", () => {
    const main = pumppadAddresses[pepuMainnet.id]!;
    expect(main.pumppad).toBe("0x0382a0C308062171Ba0577e2b14E0B1E7F05E2C1");
    expect(main.router).toBe("0x79922747546FAa425Ed52a2D0bA54a7b966cBB93");
    expect(Object.values(main).every((v) => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v))).toBe(true);
    expect(isPumppadDeployed(pepuMainnet.id, { env: {} })).toBe(true);
    const UNKNOWN = 424242;
    expect(isPumppadDeployed(UNKNOWN, { env: {} })).toBe(false);
    expect(missingPumppadContracts(UNKNOWN, { env: {} })).toEqual(["pumppad", "router"]);
    const env = { PUMPPAD_PUMPPAD: A(0x401), PUMPPAD_ROUTER: A(0x402), PUMPPAD_SPONSOR_POOL: A(0x403), PUMPPAD_LOCKER: "not-an-address" };
    expect(isPumppadDeployed(UNKNOWN, { env })).toBe(true);
    const book = resolvePumppadAddresses(UNKNOWN, { env, overrides: { router: A(0x999) } });
    expect(book).toMatchObject({ pumppad: A(0x401), router: A(0x999), sponsorPool: A(0x403), locker: undefined });
    expect(() => resolvePumppadAddresses(pepuMainnet.id, { overrides: { router: "0x12" as Address } })).toThrow(TypeError);
  });

  it("requirePumppadAddresses names the missing contracts and env vars", () => {
    expect(requirePumppadAddresses(pepuMainnet.id, ["pumppad", "locker"], { env: {} }).pumppad).toBe("0x0382a0C308062171Ba0577e2b14E0B1E7F05E2C1");
    expect(() => requirePumppadAddresses(424242, ["pumppad", "locker"], { env: {} })).toThrow(PepuNotDeployedError);
    try {
      requirePumppadAddresses(424242, ["sponsorPool"], { env: {} });
      expect.unreachable();
    } catch (e) {
      expect((e as PepuNotDeployedError).envVars).toEqual(["PUMPPAD_SPONSOR_POOL"]);
    }
  });
});

describe("ABIs (generated from pumppad-v3/out)", () => {
  it("contain every integrator entry point, events and errors", () => {
    expect(names(pumppadAbi, "function")).toEqual(
      expect.arrayContaining(["launch", "launchSponsored", "quoteBuy", "quoteSell", "claimCreatorFees", "claimReferrerFees", "bond", "alignStep", "tokenState", "currentFeeBps", "predictToken", "flushProtocol", "rescueRedeem"]),
    );
    expect(names(pumppadAbi, "function")).not.toEqual(expect.arrayContaining(["setGuardian"]));
    expect(names(pumppadAbi, "function")).not.toContain("pauseLaunches");
    expect(names(pumppadAbi, "event")).toEqual(expect.arrayContaining(["Launched", "Trade", "Bonded", "BondFailed", "AlignStepDone", "FeesAccrued", "CreatorFeesClaimed", "LaunchFeePaid"]));
    expect(names(pumppadAbi, "error")).toEqual(expect.arrayContaining(["MaxBuyExceeded", "CurveComplete", "Slippage", "AlreadyBonded", "CurveNotComplete"]));
    expect(names(bonderAbi, "error")).toEqual(expect.arrayContaining(["NotAligned"]));
    expect(names(bonderAbi, "error")).not.toContain("AlignBudgetExhausted");
    expect(names(bonderAbi, "function")).toEqual([]);
    expect(names(pumppadRouterAbi, "function").sort()).toEqual(["buy", "pumppad", "sell"]);
    expect(names(liquidityLockerAbi, "function")).toEqual(expect.arrayContaining(["collect", "releasePepu", "releaseToken", "isLocked"]));
    expect(names(sponsorPoolAbi, "function")).toEqual(expect.arrayContaining(["digest", "eip712Domain", "nonceUsed", "signer"]));
    expect(names(launchConfigAbi, "function")).toEqual(expect.arrayContaining(["launchFee", "curveSettings", "feeParams", "treasury"]));
    expect(names(launchConfigAbi, "function")).not.toContain("setLaunchFee");
    expect(names(pumpTokenAbi, "function")).toEqual(expect.arrayContaining(["bonded", "bondingPool", "permit", "burn"]));
    expect(names(tokenFactoryAbi, "function")).toContain("predict");
    expect(names(burnSinkAbi, "event")).toContain("Burn");
  });

  it("never use the retired wording", () => {
    for (const abi of [pumppadAbi, pumppadRouterAbi, liquidityLockerAbi, sponsorPoolAbi, launchConfigAbi, pumpTokenAbi, bonderAbi]) {
      expect(JSON.stringify(abi).toLowerCase()).not.toMatch(/gradu/);
    }
  });
});

// Values a mocked chain answers with. The SDK has no built-in defaults for settable parameters: they are read live.
const MOCK_TARGET_PEPU = 20_000_000n * 10n ** 18n;
const MOCK_CURVE_TOKENS = 800_000_000n * 10n ** 18n;
const MOCK_LAUNCH_FEE = 100_000n * 10n ** 18n;
const MOCK_FEES = {
  baseFeeBps: 100,
  creatorBps: 5000,
  protocolBps: 3000,
  referrerBps: 2000,
  protocolBurnBps: 3333,
  snipeStartBps: 5000,
  snipeDuration: 60,
  maxBuyWindow: 120,
  maxBuyBps: 100,
  maxInitialBuyBps: 500,
};

describe("curve math (mirrors CurveMath.sol)", () => {
  const curve = deriveCurve(MOCK_TARGET_PEPU, MOCK_CURVE_TOKENS);
  const fresh = { realPepu: 0n, tokensSold: 0n };

  it("derives the documented virtual reserves and prices (SPEC 2.1)", () => {
    expect(curve.lpTokens).toBe(200_000_000n * E18);
    // X0 = G*Tl/(Tc-Tl) = 6,666,666.67 PEPU; Y0 = Tc^2/(Tc-Tl) = 1,066,666,666.67 tokens
    expect(curve.virtualPepu0).toBe((20_000_000n * E18 * 200_000_000n) / 600_000_000n);
    expect(curve.virtualTokens0).toBe((800_000_000n * 800_000_000n * E18) / 600_000_000n);
    const range = curvePriceRange(curve);
    expect(Number(range.start) / 1e18).toBeCloseTo(0.00625, 9);
    expect(Number(range.end) / 1e18).toBeCloseTo(0.1, 9);
    expect(range.multiple).toBeCloseTo(16, 3);
    // FDV 6.25M at the start, 100M at the end
    expect(Number(marketCapPepu(range.start)) / 1e18).toBeCloseTo(6_250_000, 0);
    expect(Number(marketCapPepu(range.end)) / 1e18).toBeCloseTo(100_000_000, 0);
  });

  it("the curve end price equals the V3 initial price G / Tl", () => {
    const full = { realPepu: curve.targetPepu, tokensSold: curve.curveTokens };
    expect(Number(curveSpotPrice(curve, full)) / 1e18).toBeCloseTo(0.1, 8);
  });

  it("refuses an unsolvable curve", () => {
    expect(() => deriveCurve(1n, 400_000_000n * E18)).toThrow(RangeError);
    expect(() => deriveCurve(0n, MOCK_CURVE_TOKENS)).toThrow(RangeError);
  });

  it("buying the whole target sells (almost exactly) every curve token, never more", () => {
    const out = curveTokensOut(curve, fresh, curve.targetPepu);
    expect(out <= curve.curveTokens).toBe(true);
    expect(Number(((curve.curveTokens - out) * 1_000_000_000n) / curve.curveTokens)).toBeLessThan(2);
    expect(curveTokensOut(curve, fresh, curve.targetPepu * 10n)).toBe(curve.curveTokens);
    expect(curveTokensOut(curve, fresh, 0n)).toBe(0n);
  });

  it("a buy then a sell of the same tokens never returns more than was put in", () => {
    for (const net of [1n, 1_000n * E18, 2_500_000n * E18]) {
      const out = curveTokensOut(curve, fresh, net);
      const back = curvePepuOut(curve, { realPepu: net, tokensSold: out }, out);
      expect(back <= net).toBe(true);
    }
  });

  it("quoteCurveBuy takes the fee, rounds it up and spends exactly the value below the target", () => {
    const q = quoteCurveBuy(curve, fresh, 1_000n * E18, 100);
    expect(q).toMatchObject({ gross: 1_000n * E18, fee: 10n * E18, net: 990n * E18, refund: 0n, completes: false, feeBps: 100 });
    expect(q.tokensOut).toBe(curveTokensOut(curve, fresh, 990n * E18));
    expect(quoteCurveBuy(curve, fresh, 1n, 100).fee).toBe(1n);
  });

  it("the buy that would overfill is clipped, refunded and gets every remaining token", () => {
    const pre = curve.targetPepu - 1_000n * E18;
    const state = { realPepu: pre, tokensSold: curveTokensOut(curve, fresh, pre) };
    const q = quoteCurveBuy(curve, state, 50_000n * E18, 100);
    expect(q.completes).toBe(true);
    expect(q.net).toBe(1_000n * E18);
    expect(q.tokensOut).toBe(curve.curveTokens - state.tokensSold);
    expect(q.gross + q.refund).toBe(50_000n * E18);
    expect(q.gross - q.fee).toBe(q.net);
    // the smallest gross whose net covers the room: one wei less is not enough
    expect(((q.gross - 1n) * 9900n) / 10000n < 1_000n * E18).toBe(true);
  });

  it("quoteCurveSell takes the fee on the output and rejects more than was sold", () => {
    const net = 100_000n * E18;
    const sold = curveTokensOut(curve, fresh, net);
    const s = quoteCurveSell(curve, { realPepu: net, tokensSold: sold }, sold / 2n, 100);
    expect(s.pepuToUser + s.fee).toBe(s.gross);
    expect(s.fee).toBe((s.gross * 100n + 9999n) / 10000n);
    expect(() => quoteCurveSell(curve, { realPepu: net, tokensSold: sold }, sold + 1n, 100)).toThrow(RangeError);
  });

  it("fee decays linearly from the snipe fee to the base fee", () => {
    expect(curveFeeBps(0, MOCK_FEES)).toBe(5000);
    expect(curveFeeBps(30, MOCK_FEES)).toBe(100 + Math.floor((4900 * 30) / 60));
    expect(curveFeeBps(59, MOCK_FEES)).toBe(100 + Math.floor(4900 / 60));
    expect(curveFeeBps(60, MOCK_FEES)).toBe(100);
    expect(curveFeeBps(10_000, MOCK_FEES)).toBe(100);
    expect(curveFeeBps(5, { baseFeeBps: 100, snipeStartBps: 100, snipeDuration: 60 })).toBe(100);
  });

  it("anti-snipe window: fee, seconds left and the max-buy cap", () => {
    expect(snipeWindow(10, MOCK_FEES)).toMatchObject({ snipeSecondsLeft: 50, maxBuyActive: true, maxBuySecondsLeft: 110, maxBuyTokens: PUMPPAD_TOTAL_SUPPLY / 100n });
    expect(snipeWindow(121, MOCK_FEES)).toMatchObject({ feeBps: 100, snipeSecondsLeft: 0, maxBuyActive: false, maxBuySecondsLeft: 0 });
  });

  it("splits the fee 50/30/20, burns the surcharge and moves a missing referrer's share to protocol", () => {
    const fee = 1_000_000n;
    const a = splitTradeFee(fee, 100, true, MOCK_FEES);
    expect(a.creator).toBe(500_000n);
    expect(a.referrer).toBe(200_000n);
    expect(a.creator + a.referrer + a.treasury + a.burn).toBe(fee);
    const b = splitTradeFee(fee, 100, false, MOCK_FEES);
    expect(b.referrer).toBe(0n);
    expect(b.creator + b.treasury + b.burn).toBe(fee);
    // 50% snipe fee: only 1/50 of the fee is the base fee that gets split, the rest is burned
    const c = splitTradeFee(fee, 5000, true, MOCK_FEES);
    expect(c.burn).toBeGreaterThanOrEqual(fee - fee / 50n);
    expect(c.creator + c.referrer + c.treasury + c.burn).toBe(fee);
  });

  it("bonding progress: percentage, remaining, gross-to-fill and the full state", () => {
    const half = bondingProgress({ realPepu: curve.targetPepu / 2n, targetPepu: curve.targetPepu, feeBps: 100 });
    expect(half).toMatchObject({ progressBps: 5000, progress: 0.5, full: false, bonded: false });
    expect(half.remainingPepu).toBe(curve.targetPepu / 2n);
    expect(half.grossToFill).toBe((half.remainingPepu * 10_000n + 9899n) / 9900n);
    expect(bondingProgress({ realPepu: curve.targetPepu, targetPepu: curve.targetPepu, feeBps: 100 })).toMatchObject({ progressBps: 10_000, full: true, grossToFill: 0n });
    expect(bondingProgress({ realPepu: 0n, targetPepu: curve.targetPepu, bonded: true, feeBps: 100 })).toMatchObject({ progressBps: 10_000, bonded: true, full: false });
    expect(bondingProgress({ realPepu: 5n, targetPepu: 0n, feeBps: 100 }).progressBps).toBe(0);
  });

  it("minOutWithSlippage rounds down and validates", () => {
    expect(minOutWithSlippage(10_000n, 100)).toBe(9_900n);
    expect(minOutWithSlippage(1n, 100)).toBe(0n);
    expect(() => minOutWithSlippage(1n, -1)).toThrow(RangeError);
    expect(() => minOutWithSlippage(1n, 10_001)).toThrow(RangeError);
  });
});

describe("readers", () => {
  const base = deriveCurve(MOCK_TARGET_PEPU, MOCK_CURVE_TOKENS);
  const stateTuple = (over: Record<string, unknown> = {}) => ({
    creator: A(0x11),
    launchedAt: 1_000,
    bonded: false,
    realPepu: 5n * E18,
    tokensSold: 10n * E18,
    virtualPepu0: base.virtualPepu0,
    virtualTokens0: base.virtualTokens0,
    targetPepu: MOCK_TARGET_PEPU,
    curveTokens: MOCK_CURVE_TOKENS,
    lpTokens: 200_000_000n * E18,
    alignSold: 0n,
    alignPepu: 0n,
    creatorFees: 7n,
    positionId: 0n,
    ...over,
  });
  const client = (state: unknown) => ({
    readContract: vi.fn(async ({ functionName }: { functionName: string }) => {
      const answers: Record<string, unknown> = {
        tokenState: state,
        name: "Pepe Rocket",
        symbol: "PRKT",
        totalSupply: PUMPPAD_TOTAL_SUPPLY,
        bondingPool: A(0x77),
        quoteBuy: { gross: 100n, fee: 1n, net: 99n, tokensOut: 1_000n, refund: 0n, bps: 100n, completes: false },
        quoteSell: [990n, 10n, 100n],
        launchFee: MOCK_LAUNCH_FEE,
        curveSettings: [MOCK_TARGET_PEPU, MOCK_CURVE_TOKENS],
        treasury: A(0x99),
        feeParams: { ...MOCK_FEES },
        launchFeeBurnBps: 10_000n,
        lpFeePepuBurnBps: 0n,
        lpFeeTokenBurnBps: 10_000n,
        bondSwapCapBps: 1_000n,
      };
      return answers[functionName];
    }),
    getBlock: vi.fn(async () => ({ timestamp: 1_030n })),
  });
  const noCreator = { creator: ZERO };

  it("readTokenState names the tuple and flags unknown tokens", async () => {
    const s = await readTokenState(client(stateTuple()) as never, A(1), TOKEN);
    expect(s).toMatchObject({ creator: A(0x11), launchedAt: 1000, bonded: false, creatorFees: 7n });
    expect(isLaunchedToken(s)).toBe(true);
    expect(isLaunchedToken(await readTokenState(client(stateTuple(noCreator)) as never, A(1), TOKEN))).toBe(false);
  });

  it("stageOf distinguishes curve, a deferred bond and bonded", () => {
    expect(stageOf({ bonded: false, realPepu: 1n, targetPepu: 10n })).toBe("curve");
    expect(stageOf({ bonded: false, realPepu: 10n, targetPepu: 10n })).toBe("bond-pending");
    expect(stageOf({ bonded: true, realPepu: 0n, targetPepu: 10n })).toBe("bonded");
  });

  it("readTokenInfo combines state, curve, price, progress and the snipe window", async () => {
    const info = await readTokenInfo({ client: client(stateTuple()) as never, pumppad: A(1), config: A(2), token: TOKEN });
    expect(info).toMatchObject({ name: "Pepe Rocket", symbol: "PRKT", stage: "curve", bondingPool: A(0x77), nowSeconds: 1030 });
    expect(info!.snipe).toMatchObject({ snipeSecondsLeft: 30, maxBuyActive: true });
    expect(info!.priceWei).toBe(curveSpotPrice(curveOf(info!.state), { realPepu: 5n * E18, tokensSold: 10n * E18 }));
    const bonded = await readTokenInfo({
      client: client(stateTuple({ bonded: true, realPepu: 0n, tokensSold: MOCK_CURVE_TOKENS })) as never,
      pumppad: A(1),
      config: A(2),
      token: TOKEN,
      nowSeconds: 5_000,
    });
    expect(bonded).toMatchObject({ stage: "bonded" });
    expect(bonded!.progress.progressBps).toBe(10_000);
    expect(Number(bonded!.priceWei) / 1e18).toBeCloseTo(0.1, 8);
    expect(await readTokenInfo({ client: client(stateTuple(noCreator)) as never, pumppad: A(1), config: A(2), token: TOKEN })).toBeNull();
  });

  it("readTokenInfo reads the fee settings live from the config and refuses to guess without them", async () => {
    const c = client(stateTuple());
    const info = await readTokenInfo({ client: c as never, pumppad: A(1), config: A(2), token: TOKEN });
    expect(info!.fees).toEqual(MOCK_FEES);
    expect(c.readContract).toHaveBeenCalledWith(expect.objectContaining({ address: A(2), functionName: "feeParams" }));
    await expect(readTokenInfo({ client: c as never, pumppad: A(1), token: TOKEN })).rejects.toThrow(TypeError);
  });

  it("a failing config read rejects instead of falling back to a default", async () => {
    const failing = { readContract: vi.fn(async () => { throw new Error("rpc down"); }) };
    await expect(readLaunchConfig(failing as never, A(2))).rejects.toThrow("rpc down");
  });

  it("readSponsorConfig reads the live caps", async () => {
    const c = { readContract: vi.fn(async ({ functionName }: { functionName: string }) => (functionName === "perAddressCap" ? 3n : 50n)) };
    expect(await readSponsorConfig(c as never, A(3))).toEqual({ perAddressCap: 3n, dailyBudget: 50n });
  });

  it("on-chain quotes apply slippage to the contract's answer", async () => {
    const c = client(stateTuple()) as never;
    const b = await quoteBuy({ client: c, pumppad: A(1), token: TOKEN, pepuIn: 100n, slippageBps: 50 });
    expect(b).toMatchObject({ tokensOut: 1_000n, minTokensOut: 995n, feeBps: 100, completes: false });
    const s = await quoteSell({ client: c, pumppad: A(1), token: TOKEN, tokensIn: 5n });
    expect(s).toMatchObject({ pepuOut: 990n, minPepuOut: 980n, fee: 10n, feeBps: 100 });
  });

  it("readLaunchConfig maps the fee params to numbers", async () => {
    const cfg = await readLaunchConfig(client(stateTuple()) as never, A(2));
    expect(cfg).toMatchObject({ launchFee: MOCK_LAUNCH_FEE, launchFeeBurnBps: 10_000, targetPepu: MOCK_TARGET_PEPU, curveTokens: MOCK_CURVE_TOKENS, treasury: A(0x99), lpFeeTokenBurnBps: 10_000, bondSwapCapBps: 1_000 });
    expect(cfg.fees).toEqual(MOCK_FEES);
  });

});

describe("call builders", () => {
  const pumppad = A(0x401);
  const router = A(0x402);
  const locker = A(0x403);

  it("buildLaunchCall sends launchFee + initial buy and encodes the 4-field params", () => {
    const call = buildLaunchCall({ pumppad, launchFee: MOCK_LAUNCH_FEE, params, initialBuyPepu: parseEther("500") });
    expect(call.to).toBe(pumppad);
    expect(call.value).toBe(MOCK_LAUNCH_FEE + parseEther("500"));
    expect(call.data.slice(0, 10)).toBe(toFunctionSelector("launch((string,string,string,bytes32))"));
    const d = decodeFunctionData({ abi: pumppadAbi, data: call.data });
    expect(d.functionName).toBe("launch");
    expect(d.args?.[0]).toMatchObject({ name: "Pepe Rocket", symbol: "PRKT", salt: SALT });
    expect(buildLaunchCall({ pumppad, launchFee: 5n, params }).value).toBe(5n);
  });

  it("buildSponsoredLaunchCall sends only the initial buy and encodes the voucher", () => {
    const voucher = { creator: A(0x11), nonce: 1n, expiry: 2_000_000_000n, campaignId: 3n, maxLaunchFee: MOCK_LAUNCH_FEE };
    const sig = ("0x" + "ab".repeat(65)) as Hex;
    const call = buildSponsoredLaunchCall({ pumppad, params, voucher, signature: sig, initialBuyPepu: 7n });
    expect(call.value).toBe(7n);
    const d = decodeFunctionData({ abi: pumppadAbi, data: call.data });
    expect(d.functionName).toBe("launchSponsored");
    expect(d.args?.[1]).toMatchObject(voucher);
    expect(d.args?.[2]).toBe(sig);
    expect(buildSponsoredLaunchCall({ pumppad, params, voucher, signature: sig }).value).toBe(0n);
  });

  it("validates name, symbol, URI and salt", () => {
    expect(() => validateLaunchParams({ ...params, name: "" })).toThrow(/name/);
    expect(() => validateLaunchParams({ ...params, name: "x".repeat(PUMPPAD_LIMITS.nameBytes + 1) })).toThrow(/name/);
    expect(() => validateLaunchParams({ ...params, symbol: "é".repeat(9) })).toThrow(/symbol/);
    expect(() => validateLaunchParams({ ...params, metadataURI: "x".repeat(513) })).toThrow(/metadataURI/);
    expect(() => validateLaunchParams({ ...params, salt: "0x12" as Hex })).toThrow(/salt/);
    expect(() => buildLaunchCall({ pumppad, launchFee: -1n, params })).toThrow(RangeError);
  });

  it("randomLaunchSalt returns 32 random bytes", () => {
    const a = randomLaunchSalt();
    expect(a).toMatch(/^0x[0-9a-f]{64}$/);
    expect(randomLaunchSalt()).not.toBe(a);
  });

  it("agent attribution is off-chain data that matches the growth service's rule", () => {
    expect(buildAgentAttribution({ name: "claude-code", version: "1.2" })).toEqual({
      value: "claude-code/1.2",
      header: { [AGENT_HEADER]: "claude-code/1.2" },
      metadataAttribute: { trait_type: "Launched by", value: "claude-code/1.2" },
    });
    expect(() => buildAgentAttribution({ name: "bad<name>" })).toThrow(RangeError);
  });

  it("buy: value is the PEPU spent, referrer defaults to the zero address", () => {
    const call = buildBuyCall({ router, token: TOKEN, pepuIn: 5n * E18, minTokensOut: 9n, deadline: 1_900_000_000n });
    expect(call).toMatchObject({ to: router, value: 5n * E18 });
    const d = decodeFunctionData({ abi: pumppadRouterAbi, data: call.data });
    expect(d.functionName).toBe("buy");
    expect(d.args).toEqual([TOKEN, 9n, ZERO, 1_900_000_000n]);
    const withRef = buildBuyCall({ router, token: TOKEN, pepuIn: 1n, minTokensOut: 0n, referrer: A(0x55), deadline: 1n });
    expect(decodeFunctionData({ abi: pumppadRouterAbi, data: withRef.data }).args?.[2]).toBe(A(0x55));
  });

  it("sell sends no value and needs no approval", () => {
    const call = buildSellCall({ router, token: TOKEN, tokensIn: 10n, minPepuOut: 5n, deadline: 7n });
    expect(call.value).toBe(0n);
    expect(decodeFunctionData({ abi: pumppadRouterAbi, data: call.data })).toMatchObject({ functionName: "sell", args: [TOKEN, 10n, 5n, ZERO, 7n] });
  });

  it("rejects zero amounts", () => {
    expect(() => buildBuyCall({ router, token: TOKEN, pepuIn: 0n, minTokensOut: 0n, deadline: 1n })).toThrow(RangeError);
    expect(() => buildSellCall({ router, token: TOKEN, tokensIn: 0n, minPepuOut: 0n, deadline: 1n })).toThrow(RangeError);
    expect(() => buildAlignStepCall({ pumppad, token: TOKEN, maxTicks: 0n })).toThrow(RangeError);
  });

  it("claims, creator transfer, bonding and locker calls target the right contract and function", () => {
    const dec = (c: { data: Hex }, abi: typeof pumppadAbi | typeof liquidityLockerAbi) => decodeFunctionData({ abi, data: c.data });
    const claim = buildClaimCreatorFeesCall({ pumppad, token: TOKEN, to: A(0x66) });
    expect(claim).toMatchObject({ to: pumppad, value: 0n });
    expect(dec(claim, pumppadAbi)).toMatchObject({ functionName: "claimCreatorFees", args: [TOKEN, A(0x66)] });
    expect(dec(buildClaimReferrerFeesCall({ pumppad, to: A(0x66) }), pumppadAbi)).toMatchObject({ functionName: "claimReferrerFees", args: [A(0x66)] });
    expect(dec(buildProposeCreatorCall({ pumppad, token: TOKEN, newCreator: A(0x12) }), pumppadAbi).functionName).toBe("proposeCreator");
    expect(dec(buildAcceptCreatorCall({ pumppad, token: TOKEN }), pumppadAbi).functionName).toBe("acceptCreator");
    expect(dec(buildBondCall({ pumppad, token: TOKEN }), pumppadAbi)).toMatchObject({ functionName: "bond", args: [TOKEN] });
    expect(dec(buildAlignStepCall({ pumppad, token: TOKEN }), pumppadAbi)).toMatchObject({ functionName: "alignStep", args: [TOKEN, PUMPPAD_ALIGN_MAX_TICKS] });
    expect(dec(buildFlushProtocolCall({ pumppad }), pumppadAbi).functionName).toBe("flushProtocol");
    const collect = buildCollectLpFeesCall({ locker, positionId: 12n });
    expect(collect.to).toBe(locker);
    expect(dec(collect, liquidityLockerAbi)).toMatchObject({ functionName: "collect", args: [12n] });
    expect(dec(buildReleasePepuCall({ locker }), liquidityLockerAbi).functionName).toBe("releasePepu");
    expect(dec(buildReleaseTokenCall({ locker, token: TOKEN }), liquidityLockerAbi)).toMatchObject({ functionName: "releaseToken", args: [TOKEN] });
  });

  it("deadlineIn is seconds from now", () => {
    expect(deadlineIn(600, 1_000_000)).toBe(1_600n);
    expect(deadlineIn(undefined, 0)).toBe(600n);
  });
});

describe("voucher", () => {
  // Same struct and domain as the Pumppad v3 SponsorPool (name PumppadSponsor, version 1), see SPEC section 6.
  const domain = { chainId: 97741, verifyingContract: "0x00000000000000000000000000000000000A11cE" as Address };
  const voucher = {
    creator: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as Address,
    nonce: 42n,
    expiry: 1_900_000_000n,
    campaignId: 7n,
    maxLaunchFee: 100_000n * E18,
  };
  const PK = "0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318" as Hex;
  const VEC_DIGEST = "0x09c151e22d6ae83ae3735ca55bf95af958b52638c9855e56f3ceadbfa6c427d9";
  const VEC_SIG =
    "0xa6a9409f6c0ee6446f4befb57cdcd492f16ea836cc679abfe9395d2a45271bcb165a285e9940664bf0cb43c52e10a213ebc6e2a0935c6c5eead2c4efebd2b06d1b";

  it("matches the digest and signature vector exactly", async () => {
    expect(voucherDigest(voucher, domain)).toBe(VEC_DIGEST);
    const td = voucherTypedData(voucher, domain);
    expect(td.domain).toEqual({ name: "PumppadSponsor", version: "1", chainId: 97741, verifyingContract: domain.verifyingContract });
    expect(VOUCHER_TYPES.Voucher.map((f) => `${f.type} ${f.name}`).join(",")).toBe(
      "address creator,uint256 nonce,uint256 expiry,uint256 campaignId,uint256 maxLaunchFee",
    );
    const sig = await privateKeyToAccount(PK).signTypedData(td);
    expect(sig).toBe(VEC_SIG);
    expect(await recoverTypedDataAddress({ ...td, signature: sig })).toBe(privateKeyToAccount(PK).address);
  });

  it("the struct in the SponsorPool ABI is the voucher the SDK signs", () => {
    const digest = (sponsorPoolAbi as readonly { type: string; name?: string; inputs?: readonly { components?: readonly { name: string; type: string }[] }[] }[]).find(
      (i) => i.type === "function" && i.name === "digest",
    );
    expect(digest?.inputs?.[0]?.components?.map((c) => `${c.type} ${c.name}`).join(",")).toBe(
      "address creator,uint256 nonce,uint256 expiry,uint256 campaignId,uint256 maxLaunchFee",
    );
  });

  it("parses JSON vouchers to bigint form", () => {
    expect(parseVoucher({ ...voucher, nonce: "42", expiry: 1_900_000_000, campaignId: "7", maxLaunchFee: "100000000000000000000000" })).toEqual(voucher);
  });
});

describe("session policy and paymaster allowlist", () => {
  const pumppad = A(0x501);
  const router = A(0x601);

  it("trade scope: router buy (value-capped) and sell (no value); no approve, no launch", () => {
    const scope = describeKernelSessionScope({ calls: buildPumppadSessionCalls({ router }), validUntil: 1_900_000_000 });
    expect(scope.calls.map((c) => [c.target, c.functionName, c.selector, c.maxValueWei])).toEqual([
      [router, "buy", PUMPPAD_SELECTORS.buy, parseEther("25000").toString()],
      [router, "sell", PUMPPAD_SELECTORS.sell, "0"],
    ]);
    expect(scope.calls.some((c) => c.functionName === "approve")).toBe(false);
  });

  it("launch is opt-in and needs the pumppad address", () => {
    const calls = buildPumppadSessionCalls({ router, pumppad, allowLaunch: true, maxTradeValue: 5n, maxLaunchValue: 9n });
    expect(calls.map((c) => c.functionName)).toEqual(["launch", "buy", "sell"]);
    expect(calls[0]?.valueLimit).toBe(9n);
    expect(calls[1]?.valueLimit).toBe(5n);
    expect(() => buildPumppadSessionCalls({ router, allowLaunch: true })).toThrow(TypeError);
    expect(() => buildPumppadSessionCalls({ router, pumppad, allowLaunch: true })).toThrow(/maxLaunchValue/);
  });

  it("selectors equal viem's and signatures read well", () => {
    expect(PUMPPAD_SELECTORS.launch).toBe(toFunctionSelector("launch((string,string,string,bytes32))"));
    expect(PUMPPAD_SELECTORS.buy).toBe(toFunctionSelector("buy(address,uint256,address,uint256)"));
    expect(PUMPPAD_SELECTORS.sell).toBe(toFunctionSelector("sell(address,uint256,uint256,address,uint256)"));
    expect(pumppadSignature("buy")).toBe("buy(address,uint256,address,uint256)");
    expect(pumppadSignature("alignStep")).toBe("alignStep(address,uint256)");
  });

  it("paymaster allowlist lists the two destinations and their selectors", () => {
    const a = pumppadPaymasterAllowlist({ pumppad, router });
    expect(a.destinations).toEqual([pumppad, router]);
    expect(a.selectors[router]).toEqual([PUMPPAD_SELECTORS.buy, PUMPPAD_SELECTORS.sell]);
    expect(a.selectors[pumppad]).toContain(PUMPPAD_SELECTORS.launch);
    expect(Object.keys(a.entries)).toEqual([pumppad, router]);
  });
});

describe("service clients", () => {
  const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });

  it("indexer client builds the documented routes and query strings", async () => {
    const fetch = vi.fn().mockResolvedValue(ok({ items: [] }));
    const c = createIndexerClient({ baseUrl: "https://idx.example/", fetch });
    await c.listLaunches({ filter: "trending", limit: 5, creator: A(0xab) });
    await c.getLaunch("0xABCDEF0000000000000000000000000000000001");
    await c.getCreator(A(0x11));
    await c.launchTrades(TOKEN, { limit: 10 });
    await c.launchCandles(TOKEN, { interval: "5m", currency: "native" });
    await c.leaderboard("creators");
    const urls = fetch.mock.calls.map((x) => x[0] as string);
    expect(urls[0]).toBe(`https://idx.example/launches?filter=trending&creator=${A(0xab)}&limit=5`);
    expect(urls[1]).toBe("https://idx.example/launches/0xabcdef0000000000000000000000000000000001");
    expect(urls[2]).toBe(`https://idx.example/creators/${A(0x11).toLowerCase()}`);
    expect(urls[3]).toBe(`https://idx.example/launches/${TOKEN.toLowerCase()}/trades?limit=10`);
    expect(urls[4]).toBe(`https://idx.example/launches/${TOKEN.toLowerCase()}/candles?interval=5m&currency=native`);
    expect(urls[5]).toBe("https://idx.example/leaderboards/creators");
  });

  it("indexer errors are typed", async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: false, status: 404, json: async () => ({}), text: async () => '{"error":"not_found"}' });
    await expect(createIndexerClient({ baseUrl: "https://idx.example", fetch }).getLaunch(TOKEN)).rejects.toBeInstanceOf(PepuServiceError);
    expect(() => createIndexerClient({ baseUrl: "idx.example" })).toThrow(TypeError);
  });

  it("growth client sends the Privy token and the agent header only where needed", async () => {
    const fetch = vi.fn().mockResolvedValue(ok({ code: "PEPU-ABCDEFGH" }));
    const c = createGrowthClient({ baseUrl: "https://growth.example", fetch, agent: "claude-code/1", getAuthToken: () => "privy-jwt" });
    await c.shareIntent({ creator: A(0x11), tokenDraft: { name: "N", symbol: "S" } });
    await c.resolveReferral("ABC");
    const [intent, ref] = fetch.mock.calls as [
      [string, { method: string; headers: Record<string, string>; body: string }],
      [string, { headers: Record<string, string> }],
    ];
    expect(intent[0]).toBe("https://growth.example/share/intent");
    expect(intent[1].method).toBe("POST");
    expect(intent[1].headers.authorization).toBe("Bearer privy-jwt");
    expect(intent[1].headers["x-pepu-agent"]).toBe("claude-code/1");
    expect(JSON.parse(intent[1].body)).toMatchObject({ creator: A(0x11) });
    expect(ref[1].headers.authorization).toBeUndefined();
  });

  it("growth client refuses an authenticated route without getAuthToken", async () => {
    const c = createGrowthClient({ baseUrl: "https://growth.example", fetch: vi.fn() });
    await expect(c.shareVerify({ tweetUrl: "https://x.com/a/status/1" })).rejects.toThrow(/getAuthToken/);
  });

  it("resolveServiceUrls reads env and rejects non-http values", () => {
    expect(resolveServiceUrls({ PEPU_INDEXER_URL: "https://i.example/", PEPU_GROWTH_URL: "ftp://x" })).toEqual({ indexerUrl: "https://i.example", growthUrl: null });
    expect(resolveServiceUrls({})).toEqual({ indexerUrl: null, growthUrl: null });
  });
});
