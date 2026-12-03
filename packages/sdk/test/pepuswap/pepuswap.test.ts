import { decodeFunctionData, getAddress, parseEther } from "viem";
import type { Address } from "viem";
import { describe, expect, it, vi } from "vitest";

import {
  MAX_SQRT_RATIO,
  MAX_TICK,
  MIN_SQRT_RATIO,
  MIN_TICK,
  PEPUSWAP_FEE_TIERS,
  ROUTER_ADDRESS_THIS,
  applySlippageDown,
  applySlippageUp,
  buildApprove,
  buildCollect,
  buildCreatePool,
  buildDecreaseLiquidity,
  buildIncreaseLiquidity,
  buildMint,
  buildPepuswapSessionCalls,
  buildSwap,
  candidateRoutes,
  computePriceImpact,
  decodePath,
  encodePath,
  encodePathReversed,
  fullRangeTicks,
  getAmountsForLiquidity,
  getLiquidityForAmounts,
  getPepuswapAddresses,
  getSqrtRatioAtTick,
  getTickAtSqrtRatio,
  nearestUsableTick,
  pepuswapAddresses,
  pepuswapMatchesRegistry,
  pepuswapPaymasterDestinations,
  poolKey,
  positionManagerAbi,
  priceToTick,
  quoteBestRoute,
  swapRouter02Abi,
  tickToPrice,
} from "../../src/pepuswap/index.js";
import type { PoolSnapshot, V3Route } from "../../src/pepuswap/index.js";

const { wpepu, usdc, usdt } = pepuswapAddresses;
const ME: Address = "0x1111111111111111111111111111111111111111";
const TOKEN: Address = "0x2222222222222222222222222222222222222222";

describe("address book", () => {
  it("agrees with the dex.ts registry", () => {
    expect(pepuswapMatchesRegistry()).toBe(true);
  });
  it("rejects testnet", () => {
    expect(() => getPepuswapAddresses(97740)).toThrow(RangeError);
    expect(getPepuswapAddresses(97741).factory).toBe("0x5984B8BF2d4dB9C0aCB1d7924762e4474D80C807");
  });
});

describe("tick math", () => {
  it("matches the Uniswap reference values", () => {
    expect(getSqrtRatioAtTick(0)).toBe(1n << 96n);
    expect(getSqrtRatioAtTick(MIN_TICK)).toBe(MIN_SQRT_RATIO);
    expect(getSqrtRatioAtTick(MAX_TICK)).toBe(MAX_SQRT_RATIO);
  });
  it("round-trips tick and sqrt ratio", () => {
    for (const t of [-887272, -200000, -60, -1, 0, 1, 59, 12345, 887271]) {
      expect(getTickAtSqrtRatio(getSqrtRatioAtTick(t))).toBe(t);
    }
    expect(getTickAtSqrtRatio(getSqrtRatioAtTick(100) + 1n)).toBe(100);
  });
  it("rejects out of range ticks", () => {
    expect(() => getSqrtRatioAtTick(MAX_TICK + 1)).toThrow(RangeError);
  });
  it("snaps to spacing and builds full range", () => {
    expect(nearestUsableTick(95, 60)).toBe(120);
    expect(nearestUsableTick(89, 60)).toBe(60);
    expect(nearestUsableTick(-95, 60)).toBe(-120);
    expect(fullRangeTicks(60)).toEqual({ tickLower: -887220, tickUpper: 887220 });
  });
  it("converts price and tick with decimals", () => {
    const tick = priceToTick(2000, 18, 6);
    expect(tickToPrice(tick, 18, 6)).toBeCloseTo(2000, -1);
    expect(() => priceToTick(0, 18, 6)).toThrow(RangeError);
  });
  it("computes liquidity and amounts consistently", () => {
    const sa = getSqrtRatioAtTick(-600);
    const sb = getSqrtRatioAtTick(600);
    const sp = getSqrtRatioAtTick(0);
    const l = getLiquidityForAmounts(sp, sa, sb, parseEther("10"), parseEther("10"));
    const { amount0, amount1 } = getAmountsForLiquidity(sp, sa, sb, l);
    expect(amount0 <= parseEther("10")).toBe(true);
    expect(amount1 <= parseEther("10")).toBe(true);
    expect(amount0 > parseEther("9.99")).toBe(true);
    expect(getAmountsForLiquidity(getSqrtRatioAtTick(-1200), sa, sb, l).amount1).toBe(0n);
    expect(getAmountsForLiquidity(getSqrtRatioAtTick(1200), sa, sb, l).amount0).toBe(0n);
  });
});

describe("routes", () => {
  const route: V3Route = { tokens: [wpepu, usdc, usdt], fees: [3000, 500] };
  it("encodes and decodes packed paths", () => {
    const path = encodePath(route);
    expect(path.length).toBe(2 + (20 + 3 + 20 + 3 + 20) * 2);
    expect(decodePath(path)).toEqual({ tokens: route.tokens.map((t) => getAddress(t)), fees: [3000, 500] });
    expect(decodePath(encodePathReversed(route)).tokens[0]).toBe(getAddress(usdt));
  });
  it("rejects malformed routes", () => {
    expect(() => encodePath({ tokens: [wpepu], fees: [] })).toThrow(RangeError);
  });
  it("generates direct and two-hop candidates without loops", () => {
    const r = candidateRoutes({ tokenIn: wpepu, tokenOut: TOKEN, connectors: [wpepu, usdc, usdt] });
    expect(r.filter((x) => x.fees.length === 1)).toHaveLength(PEPUSWAP_FEE_TIERS.length);
    expect(r.filter((x) => x.fees.length === 2)).toHaveLength(32);
    expect(candidateRoutes({ tokenIn: wpepu, tokenOut: wpepu, connectors: [usdc] })).toEqual([]);
    expect(candidateRoutes({ tokenIn: wpepu, tokenOut: TOKEN, connectors: [usdc], maxHops: 1 })).toHaveLength(4);
  });
});

describe("buildSwap", () => {
  const deadline = 2_000_000_000n;
  function decodeOuter(call: { data: `0x${string}` }) {
    const outer = decodeFunctionData({ abi: swapRouter02Abi, data: call.data });
    expect(outer.functionName).toBe("multicall");
    const [dl, inner] = outer.args as [bigint, `0x${string}`[]];
    return { dl, inner: inner.map((d) => decodeFunctionData({ abi: swapRouter02Abi, data: d })) };
  }

  it("native in, single hop exact-in: value is the amount, no unwrap", () => {
    const call = buildSwap({ mode: "exactIn", route: { tokens: [wpepu, usdc], fees: [500] }, recipient: ME, amount: parseEther("5"), limit: 1000n, nativeIn: true, deadline });
    expect(call.to).toBe(pepuswapAddresses.swapRouter02);
    expect(call.value).toBe(parseEther("5"));
    const { dl, inner } = decodeOuter(call);
    expect(dl).toBe(deadline);
    expect(inner).toHaveLength(1);
    expect(inner[0]?.functionName).toBe("exactInputSingle");
  });
  it("native out unwraps to the recipient", () => {
    const call = buildSwap({ mode: "exactIn", route: { tokens: [usdc, wpepu], fees: [3000] }, recipient: ME, amount: 1_000_000n, limit: 777n, nativeOut: true, deadline });
    expect(call.value).toBe(0n);
    const { inner } = decodeOuter(call);
    expect(inner.map((i) => i.functionName)).toEqual(["exactInputSingle", "unwrapWETH9"]);
    const swapArgs = inner[0]?.args?.[0] as { recipient: string };
    expect(swapArgs.recipient).toBe(ROUTER_ADDRESS_THIS);
    expect(inner[1]?.args).toEqual([777n, ME]);
  });
  it("multi-hop exact-in uses a packed path", () => {
    const route: V3Route = { tokens: [wpepu, usdc, TOKEN], fees: [3000, 10000] };
    const { inner } = decodeOuter(buildSwap({ mode: "exactIn", route, recipient: ME, amount: 10n ** 18n, limit: 1n, nativeIn: true, deadline }));
    expect(inner[0]?.functionName).toBe("exactInput");
    expect((inner[0]?.args?.[0] as { path: string }).path).toBe(encodePath(route));
  });
  it("exact-out with native in sends the max and refunds", () => {
    const call = buildSwap({ mode: "exactOut", route: { tokens: [wpepu, usdc], fees: [500] }, recipient: ME, amount: 50_000_000n, limit: parseEther("100"), nativeIn: true, deadline });
    expect(call.value).toBe(parseEther("100"));
    expect(decodeOuter(call).inner.map((i) => i.functionName)).toEqual(["exactOutputSingle", "refundETH"]);
  });
  it("exact-out multi-hop reverses the path and unwraps native out", () => {
    const route: V3Route = { tokens: [usdc, usdt, wpepu], fees: [100, 3000] };
    const { inner } = decodeOuter(buildSwap({ mode: "exactOut", route, recipient: ME, amount: parseEther("3"), limit: 9_000_000n, nativeOut: true, deadline }));
    expect(inner.map((i) => i.functionName)).toEqual(["exactOutput", "unwrapWETH9"]);
    expect((inner[0]?.args?.[0] as { path: string }).path).toBe(encodePathReversed(route));
    expect(inner[1]?.args).toEqual([parseEther("3"), ME]);
  });
  it("rejects zero amounts", () => {
    expect(() => buildSwap({ mode: "exactIn", route: { tokens: [wpepu, usdc], fees: [500] }, recipient: ME, amount: 0n, limit: 0n, deadline })).toThrow(RangeError);
  });
  it("builds exact-amount approvals", () => {
    const c = buildApprove({ token: usdc, spender: pepuswapAddresses.swapRouter02, amount: 123n });
    expect(c.value).toBe(0n);
    expect(c.to).toBe(usdc);
  });
});

describe("slippage", () => {
  it("rounds in the safe direction", () => {
    expect(applySlippageDown(1000n, 100)).toBe(990n);
    expect(applySlippageUp(1000n, 100)).toBe(1010n);
    expect(() => applySlippageDown(1n, 10_001)).toThrow(RangeError);
  });
});

function pool(token0: Address, token1: Address, fee: number, liquidity: bigint, tick = 0): PoolSnapshot {
  return { address: "0x3333333333333333333333333333333333333333", token0, token1, fee, liquidity, sqrtPriceX96: getSqrtRatioAtTick(tick), tick };
}

describe("quoteBestRoute", () => {
  it("only quotes routes whose pools exist and picks the best output", async () => {
    const poolAddr: Address = "0x4444444444444444444444444444444444444444";
    const multicall = vi.fn(async ({ contracts }: { contracts: { functionName: string; args?: readonly unknown[] }[] }) =>
      contracts.map((c) => {
        if (c.functionName === "getPool") {
          const fee = (c.args as unknown[])[2];
          return { status: "success", result: fee === 500 || fee === 3000 ? poolAddr : "0x0000000000000000000000000000000000000000" };
        }
        if (c.functionName === "liquidity") return { status: "success", result: 10n ** 18n };
        return { status: "success", result: [getSqrtRatioAtTick(0), 0, 0, 0, 0, 0, true] };
      }),
    );
    const simulateContract = vi.fn(async ({ args }: { args: [`0x${string}`, bigint] }) => {
      const path = decodePath(args[0]);
      const out = path.fees[0] === 500 ? 990_000n : 980_000n;
      return { result: [out, [], [], BigInt(path.fees.length) * 150_000n] };
    });
    // @ts-expect-error minimal mock of the viem client surface used
    const res = await quoteBestRoute({ client: { multicall, simulateContract }, mode: "exactIn", tokenIn: wpepu, tokenOut: TOKEN, amount: 1_000_000n });
    expect(res.routesTried).toBe(10);
    expect(res.best?.route.fees).toEqual([500]);
    expect(res.best?.amountOut).toBe(990_000n);
    expect(res.all).toHaveLength(10);
    expect(res.best?.priceImpact).toBeGreaterThanOrEqual(0);
  });
  it("returns no best route when nothing has liquidity", async () => {
    const multicall = vi.fn(async ({ contracts }: { contracts: unknown[] }) => contracts.map(() => ({ status: "success", result: "0x0000000000000000000000000000000000000000" })));
    // @ts-expect-error minimal mock
    const res = await quoteBestRoute({ client: { multicall, simulateContract: vi.fn() }, mode: "exactOut", tokenIn: wpepu, tokenOut: TOKEN, amount: 5n });
    expect(res.best).toBeUndefined();
    expect(res.routesTried).toBe(0);
  });
  it("tells a network failure apart from a route that simply has no liquidity", async () => {
    const poolAddr: Address = "0x4444444444444444444444444444444444444444";
    const multicall = vi.fn(async ({ contracts }: { contracts: { functionName: string }[] }) =>
      contracts.map((c) => (c.functionName === "getPool" ? { status: "success", result: poolAddr } : c.functionName === "liquidity" ? { status: "success", result: 1n } : { status: "success", result: [getSqrtRatioAtTick(0), 0, 0, 0, 0, 0, true] })),
    );
    const timeout = Object.assign(new Error("The request timed out."), { name: "TimeoutError" });
    // @ts-expect-error minimal mock
    await expect(quoteBestRoute({ client: { multicall, simulateContract: vi.fn(async () => { throw timeout; }) }, mode: "exactIn", tokenIn: wpepu, tokenOut: TOKEN, amount: 5n })).rejects.toThrow(/timed out/);
    const revert = Object.assign(new Error("execution reverted"), { name: "ContractFunctionExecutionError", cause: Object.assign(new Error("x"), { name: "ContractFunctionRevertedError" }) });
    // @ts-expect-error minimal mock
    const none = await quoteBestRoute({ client: { multicall, simulateContract: vi.fn(async () => { throw revert; }) }, mode: "exactIn", tokenIn: wpepu, tokenOut: TOKEN, amount: 5n });
    expect(none.best).toBeUndefined();
  });
  it("rejects zero amount", async () => {
    // @ts-expect-error minimal mock
    await expect(quoteBestRoute({ client: {}, mode: "exactIn", tokenIn: wpepu, tokenOut: TOKEN, amount: 0n })).rejects.toThrow(RangeError);
  });
});

describe("computePriceImpact", () => {
  it("is zero at spot and grows with the shortfall", () => {
    const [t0, t1] = wpepu.toLowerCase() < usdc.toLowerCase() ? [wpepu, usdc] : [usdc, wpepu];
    const pools = new Map([[poolKey(wpepu, usdc, 3000), pool(t0, t1, 3000, 1n)]]);
    const route: V3Route = { tokens: [wpepu, usdc], fees: [3000] };
    const atSpot = computePriceImpact({ mode: "exactIn", route, pools, amountIn: 1_000_000n, amountOut: 1_000_000n });
    const worse = computePriceImpact({ mode: "exactIn", route, pools, amountIn: 1_000_000n, amountOut: 900_000n });
    expect(atSpot).toBe(0);
    expect(worse).toBeCloseTo(0.1, 5);
    expect(computePriceImpact({ mode: "exactOut", route, pools, amountIn: 1_100_000n, amountOut: 1_000_000n })).toBeCloseTo(0.1, 5);
  });
});

describe("positions", () => {
  const deadline = 2_000_000_000n;
  it("mint sorts tokens and sets slippage minimums", () => {
    const call = buildMint({ tokenA: usdc, tokenB: TOKEN, fee: 3000, tickLower: -600, tickUpper: 600, amountADesired: 1000n, amountBDesired: 2000n, slippageBps: 100, recipient: ME, deadline });
    expect(call.value).toBe(0n);
    const d = decodeFunctionData({ abi: positionManagerAbi, data: call.data });
    expect(d.functionName).toBe("mint");
    const a = d.args?.[0] as { token0: string; token1: string; amount0Desired: bigint; amount0Min: bigint };
    expect(a.token0.toLowerCase() < a.token1.toLowerCase()).toBe(true);
    const usdcIs0 = usdc.toLowerCase() < TOKEN.toLowerCase();
    expect(a.amount0Desired).toBe(usdcIs0 ? 1000n : 2000n);
    expect(a.amount0Min).toBe(((usdcIs0 ? 1000n : 2000n) * 9900n) / 10000n);
  });
  it("mint with a native leg sends value and refunds", () => {
    const call = buildMint({ tokenA: wpepu, tokenB: usdc, fee: 500, tickLower: -60, tickUpper: 60, amountADesired: parseEther("2"), amountBDesired: 5000n, slippageBps: 50, recipient: ME, deadline, nativeToken: wpepu });
    expect(call.value).toBe(parseEther("2"));
    const outer = decodeFunctionData({ abi: positionManagerAbi, data: call.data });
    expect(outer.functionName).toBe("multicall");
    const inner = (outer.args?.[0] as `0x${string}`[]).map((x) => decodeFunctionData({ abi: positionManagerAbi, data: x }).functionName);
    expect(inner).toEqual(["mint", "refundETH"]);
  });
  it("rejects inverted ranges", () => {
    expect(() => buildMint({ tokenA: usdc, tokenB: TOKEN, fee: 3000, tickLower: 60, tickUpper: -60, amountADesired: 1n, amountBDesired: 1n, slippageBps: 0, recipient: ME, deadline })).toThrow(RangeError);
  });
  it("creates a pool with sorted tokens", () => {
    const call = buildCreatePool({ tokenA: usdc, tokenB: TOKEN, fee: 3000, sqrtPriceX96: 1n << 96n });
    expect(decodeFunctionData({ abi: positionManagerAbi, data: call.data }).functionName).toBe("createAndInitializePoolIfNecessary");
  });
  it("increase with a native leg pays the right side", () => {
    const token0 = wpepu.toLowerCase() < usdc.toLowerCase() ? wpepu : usdc;
    const call = buildIncreaseLiquidity({ tokenId: 7n, amount0Desired: 100n, amount1Desired: 200n, slippageBps: 100, deadline, nativeToken: wpepu, token0 });
    expect(call.value).toBe(token0 === wpepu ? 100n : 200n);
  });
  it("decrease collects and optionally burns and unwraps", () => {
    const names = (data: `0x${string}`) =>
      (decodeFunctionData({ abi: positionManagerAbi, data }).args?.[0] as `0x${string}`[]).map((x) => decodeFunctionData({ abi: positionManagerAbi, data: x }).functionName);
    const base = { tokenId: 9n, liquidity: 500n, expectedAmount0: 100n, expectedAmount1: 100n, slippageBps: 100, deadline, recipient: ME };
    expect(names(buildDecreaseLiquidity(base).data)).toEqual(["decreaseLiquidity", "collect"]);
    expect(names(buildDecreaseLiquidity({ ...base, burn: true }).data)).toEqual(["decreaseLiquidity", "collect", "burn"]);
    expect(names(buildDecreaseLiquidity({ ...base, collect: false }).data)).toEqual(["decreaseLiquidity"]);
    const [t0, t1] = wpepu.toLowerCase() < usdc.toLowerCase() ? [wpepu, usdc] : [usdc, wpepu];
    expect(names(buildDecreaseLiquidity({ ...base, token0: t0, token1: t1, unwrapNative: true }).data)).toEqual(["decreaseLiquidity", "collect", "unwrapWETH9", "sweepToken"]);
  });
  it("collect is a single call without a native leg", () => {
    const call = buildCollect({ tokenId: 3n, recipient: ME });
    expect(decodeFunctionData({ abi: positionManagerAbi, data: call.data }).functionName).toBe("collect");
  });
});

describe("session scope", () => {
  it("limits a session to router multicall with a value cap", () => {
    const calls = buildPepuswapSessionCalls({ maxValuePerTrade: parseEther("1000") });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.target).toBe(pepuswapAddresses.swapRouter02);
    expect(calls[0]?.functionName).toBe("multicall");
    expect(pepuswapPaymasterDestinations()).toEqual([pepuswapAddresses.swapRouter02]);
    expect(pepuswapPaymasterDestinations({ liquidity: true })).toHaveLength(2);
  });
});
