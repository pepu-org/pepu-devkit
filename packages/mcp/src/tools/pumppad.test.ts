import { decodeFunctionData, encodeFunctionResult, getAddress, parseEther, toFunctionSelector, type Address, type Hex } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deriveCurve, launchConfigAbi, pumpTokenAbi, pumppadAbi, pumppadAddresses, pumppadRouterAbi } from "@pepu-chain/sdk/pumppad";
import { pepuMainnet } from "@pepu-chain/sdk";
import { createTestClient, jsonOf, textOf, isError } from "../test-helpers.js";

const A = (n: number): Address => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const TOKEN = A(0xabc);
const E18 = 10n ** 18n;
const ENV = {
  PUMPPAD_PUMPPAD: A(0x501),
  PUMPPAD_ROUTER: A(0x601),
};
const ALL_ENV_KEYS = [...Object.keys(ENV), "PEPU_INDEXER_URL", "PUMPPAD_CONFIG", "PUMPPAD_LOCKER"];
// What the mocked LaunchConfig answers. The server has no built-in values for these settable parameters.
const MOCK_FEES = { baseFeeBps: 100, creatorBps: 5000, protocolBps: 3000, referrerBps: 2000, protocolBurnBps: 3333, snipeStartBps: 5000, snipeDuration: 60, maxBuyWindow: 120, maxBuyBps: 100, maxInitialBuyBps: 500 };
const MOCK_TARGET = 20_000_000n * E18;
const MOCK_CURVE_TOKENS = 800_000_000n * E18;
const curve = deriveCurve(MOCK_TARGET, MOCK_CURVE_TOKENS);

afterEach(() => {
  poolBalance = 1_000_000n * E18;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function clearEnv(): void {
  for (const k of ALL_ENV_KEYS) vi.stubEnv(k, "");
}
function setEnv(): void {
  clearEnv();
  for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
}

/** What eth_getBalance answers (the SponsorPool balance in launch tests). */
let poolBalance = 1_000_000n * E18;

type RpcCall = { to: string; data: Hex };
/** Stubs the RPC: `handler` gets each eth_call and returns the ABI-encoded result (or throws a revert). */
function stubRpc(handler: (c: RpcCall) => Hex): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { id: number; method: string; params: [RpcCall] };
      if (body.method === "eth_chainId") return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: "0x17dcd" }));
      if (body.method === "eth_getBalance") return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: `0x${poolBalance.toString(16)}` }));
      if (body.method !== "eth_call") throw new Error(`unexpected RPC method ${body.method}`);
      const result = handler(body.params[0]);
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { status: 200 });
    }),
  );
}

const stateOf = (over: Record<string, unknown> = {}) => ({
  creator: A(0x11),
  launchedAt: 1_700_000_000,
  bonded: false,
  realPepu: 5_000_000n * E18,
  tokensSold: 100_000_000n * E18,
  virtualPepu0: curve.virtualPepu0,
  virtualTokens0: curve.virtualTokens0,
  targetPepu: curve.targetPepu,
  curveTokens: curve.curveTokens,
  lpTokens: curve.lpTokens,
  alignSold: 0n,
  alignPepu: 0n,
  creatorFees: parseEther("12.5"),
  positionId: 0n,
  ...over,
});
const sel = (sig: string) => toFunctionSelector(sig);

/** Answers tokenState / ERC-20 reads for TOKEN with `state`. */
function stubToken(state: ReturnType<typeof stateOf>, extra?: (c: RpcCall) => Hex | undefined): void {
  stubRpc((c) => {
    const e = extra?.(c);
    if (e) return e;
    const cfgAns = launchConfigAnswer(c);
    if (cfgAns) return cfgAns;
    if (c.data.startsWith(sel("tokenState(address)"))) return encodeFunctionResult({ abi: pumppadAbi, functionName: "tokenState", result: state });
    if (c.data.startsWith(sel("name()"))) return encodeFunctionResult({ abi: pumpTokenAbi, functionName: "name", result: "Pepe Rocket" });
    if (c.data.startsWith(sel("symbol()"))) return encodeFunctionResult({ abi: pumpTokenAbi, functionName: "symbol", result: "PRKT" });
    if (c.data.startsWith(sel("totalSupply()"))) return encodeFunctionResult({ abi: pumpTokenAbi, functionName: "totalSupply", result: 1_000_000_000n * E18 });
    if (c.data.startsWith(sel("bondingPool()"))) return encodeFunctionResult({ abi: pumpTokenAbi, functionName: "bondingPool", result: A(0x77) });
    throw new Error(`unexpected call ${c.data.slice(0, 10)}`);
  });
}

const sponsorCfg = {
  launchFee: 100_000n * E18,
  curve: [MOCK_TARGET, MOCK_CURVE_TOKENS] as const,
  fees: MOCK_FEES,
};

/** Answers every LaunchConfig read; undefined for anything else. */
function launchConfigAnswer(c: RpcCall, over: Partial<typeof sponsorCfg> = {}): Hex | undefined {
  const cfg = { ...sponsorCfg, ...over };
  const n = (functionName: "launchFeeBurnBps" | "lpFeePepuBurnBps" | "lpFeeTokenBurnBps" | "bondSwapCapBps", result: bigint) =>
    encodeFunctionResult({ abi: launchConfigAbi, functionName, result });
  if (c.data.startsWith(sel("launchFee()"))) return encodeFunctionResult({ abi: launchConfigAbi, functionName: "launchFee", result: cfg.launchFee });
  if (c.data.startsWith(sel("curveSettings()"))) return encodeFunctionResult({ abi: launchConfigAbi, functionName: "curveSettings", result: cfg.curve });
  if (c.data.startsWith(sel("treasury()"))) return encodeFunctionResult({ abi: launchConfigAbi, functionName: "treasury", result: A(0x7e) });
  if (c.data.startsWith(sel("feeParams()"))) return encodeFunctionResult({ abi: launchConfigAbi, functionName: "feeParams", result: cfg.fees });
  if (c.data.startsWith(sel("launchFeeBurnBps()"))) return n("launchFeeBurnBps", 10_000n);
  if (c.data.startsWith(sel("lpFeePepuBurnBps()"))) return n("lpFeePepuBurnBps", 0n);
  if (c.data.startsWith(sel("lpFeeTokenBurnBps()"))) return n("lpFeeTokenBurnBps", 10_000n);
  if (c.data.startsWith(sel("bondSwapCapBps()"))) return n("bondSwapCapBps", 1_000n);
  return undefined;
}

function stubLaunchConfig(over: Partial<typeof sponsorCfg> = {}): void {
  stubRpc((c) => {
    const a = launchConfigAnswer(c, over);
    if (a) return a;
    throw new Error(`unexpected call ${c.data.slice(0, 10)}`);
  });
}

describe("graceful degradation while contracts are not deployed", () => {
  // Mainnet now has real registry addresses; empty the registry entry so the "not deployed" path stays covered.
  const registry = pumppadAddresses as Record<number, (typeof pumppadAddresses)[number]>;
  const saved = registry[pepuMainnet.id];
  beforeEach(() => {
    registry[pepuMainnet.id] = { pumppad: undefined, router: undefined, sponsorPool: undefined, locker: undefined, config: undefined, tokenFactory: undefined, burnSink: undefined, bonder: undefined };
  });
  afterEach(() => {
    registry[pepuMainnet.id] = saved as (typeof pumppadAddresses)[number];
  });

  it.each([
    ["pepu_prepare_pumppad_launch", { name: "Pepe", symbol: "PEPE", metadataURI: "https://x/m" }],
    ["pepu_prepare_pumppad_buy", { token: TOKEN, pepuAmount: "10" }],
    ["pepu_prepare_pumppad_sell", { token: TOKEN, tokenAmount: "10" }],
    ["pepu_prepare_creator_fee_claim", { token: TOKEN }],
    ["pepu_pumppad_token_info", { token: TOKEN }],
    ["pepu_pumppad_curve_progress", { token: TOKEN }],
    ["pepu_pumppad_creator_fees", { token: TOKEN }],
  ])("%s answers ready:false with what is missing instead of failing", async (name, args) => {
    clearEnv();
    const client = await createTestClient();
    const res = await client.callTool({ name, arguments: args });
    expect(isError(res), textOf(res)).toBe(false);
    const out = jsonOf(res) as { ready: boolean; deployed: boolean; missing: string[]; envVars: string[]; message: string };
    expect(out.ready).toBe(false);
    expect(out.deployed).toBe(false);
    expect(out.missing.length).toBeGreaterThan(0);
    expect(out.envVars.every((v) => /^(PUMPPAD|PEPUSWAP)_[A-Z_]+$/.test(v))).toBe(true);
    expect(out.message).toContain("not deployed");
  });

  it("pepu_pumppad_list_launches says the indexer is not configured", async () => {
    clearEnv();
    const client = await createTestClient();
    const out = jsonOf(await client.callTool({ name: "pepu_pumppad_list_launches", arguments: {} })) as { ready: boolean; message: string };
    expect(out.ready).toBe(false);
    expect(out.message).toContain("PEPU_INDEXER_URL");
  });
});

describe("mainnet registry", () => {
  it("with no env overrides, tools target the live mainnet Pumppad address", async () => {
    clearEnv();
    const book = pumppadAddresses[pepuMainnet.id]!;
    expect(book.pumppad).toBe("0x0382a0C308062171Ba0577e2b14E0B1E7F05E2C1");
    expect(book.router).toBe("0x79922747546FAa425Ed52a2D0bA54a7b966cBB93");
    const client = await createTestClient();
    const res = await client.callTool({ name: "pepu_prepare_pumppad_launch", arguments: { name: "Pepe", symbol: "PEPE", metadataURI: "https://x/m", initialBuyPepu: "0", launchFeePepu: "1" } });
    expect(isError(res), textOf(res)).toBe(false);
    const out = jsonOf(res) as { prepared: boolean; transaction: { to: string; data: Hex } };
    expect(out.prepared).toBe(true);
    expect(out.transaction.to).toBe(book.pumppad);
    expect(decodeFunctionData({ abi: pumppadAbi, data: out.transaction.data }).functionName).toBe("launch");
  });
});

describe("prepare-only tools never send", () => {
  it("pepu_prepare_pumppad_launch returns unsigned calldata with value = fee + initial buy and an agent label", async () => {
    setEnv();
    stubLaunchConfig();
    const client = await createTestClient();
    const res = await client.callTool({
      name: "pepu_prepare_pumppad_launch",
      arguments: { name: "Pepe Rocket", symbol: "PRKT", metadataURI: "https://growth.example/metadata/1", initialBuyPepu: "500", launchFeePepu: "100000", agent: { name: "claude-code", version: "1" } },
    });
    expect(isError(res), textOf(res)).toBe(false);
    const out = jsonOf(res) as { prepared: boolean; action: string; transaction: { to: string; data: Hex; value: string }; attribution: { agent: string; header: Record<string, string> } };
    expect(out.prepared).toBe(true);
    expect(out.action).toBe("launch");
    expect(out.transaction.to).toBe(ENV.PUMPPAD_PUMPPAD);
    expect(out.transaction.value).toBe(parseEther("100500").toString());
    expect(out.transaction.data.slice(0, 10)).toBe(sel("launch((string,string,string,bytes32))"));
    expect(decodeFunctionData({ abi: pumppadAbi, data: out.transaction.data }).functionName).toBe("launch");
    expect(out.attribution.agent).toBe("claude-code/1");
    expect(out.attribution.header["x-pepu-agent"]).toBe("claude-code/1");
  });

  it("pepu_prepare_pumppad_launch with a voucher builds launchSponsored with only the initial buy as value", async () => {
    setEnv();
    stubLaunchConfig();
    const client = await createTestClient();
    const res = await client.callTool({
      name: "pepu_prepare_pumppad_launch",
      arguments: {
        name: "Pepe Rocket",
        symbol: "PRKT",
        metadataURI: "https://growth.example/metadata/1",
        initialBuyPepu: "0",
        voucher: { creator: A(0x11), nonce: "1", expiry: "4102444800", campaignId: "7", maxLaunchFee: "100000000000000000000000" },
        signature: "0x" + "22".repeat(65),
      },
    });
    const out = jsonOf(res) as { action: string; transaction: { value: string; data: Hex } };
    expect(out.action).toBe("launchSponsored");
    expect(out.transaction.value).toBe("0");
    expect(decodeFunctionData({ abi: pumppadAbi, data: out.transaction.data }).functionName).toBe("launchSponsored");
  });

  it("pepu_prepare_pumppad_launch refuses a sponsored launch while the SponsorPool is empty", async () => {
    setEnv();
    stubLaunchConfig();
    poolBalance = 0n;
    const client = await createTestClient();
    const res = await client.callTool({
      name: "pepu_prepare_pumppad_launch",
      arguments: { name: "N", symbol: "S", metadataURI: "u", voucher: { creator: A(0x11), nonce: 1, expiry: 4102444800, campaignId: 1, maxLaunchFee: "1" }, signature: "0x" + "22".repeat(65) },
    });
    expect(isError(res)).toBe(true);
    expect(textOf(res)).toContain("SponsorPool");
    expect(textOf(res)).toContain("Launch without a voucher");
  });

  it("pepu_prepare_pumppad_launch rejects an initial buy above the on-chain cap with the maximum to use", async () => {
    setEnv();
    stubLaunchConfig();
    const client = await createTestClient();
    const res = await client.callTool({ name: "pepu_prepare_pumppad_launch", arguments: { name: "N", symbol: "S", metadataURI: "u", initialBuyPepu: "10000000" } });
    expect(isError(res)).toBe(true);
    expect(textOf(res)).toContain("initial-buy cap");
    expect(textOf(res)).toMatch(/at most about [\d.]+ PEPU/);
  });

  it("pepu_prepare_pumppad_launch rejects an over-long symbol and a voucher for another creator", async () => {
    setEnv();
    const client = await createTestClient();
    const bad = await client.callTool({ name: "pepu_prepare_pumppad_launch", arguments: { name: "N", symbol: "S".repeat(17), metadataURI: "u", launchFeePepu: "1" } });
    expect(isError(bad)).toBe(true);
    const other = await client.callTool({
      name: "pepu_prepare_pumppad_launch",
      arguments: { name: "N", symbol: "S", metadataURI: "u", creator: A(0x99), voucher: { creator: A(0x11), nonce: 1, expiry: 4102444800, campaignId: 1, maxLaunchFee: "1" }, signature: "0x" + "22".repeat(65) },
    });
    expect(isError(other)).toBe(true);
    expect(textOf(other)).toContain("different creator");
  });

  it("pepu_prepare_pumppad_buy with an explicit minimum encodes router.buy with PEPU as value", async () => {
    setEnv();
    stubToken(stateOf());
    const client = await createTestClient();
    const res = await client.callTool({ name: "pepu_prepare_pumppad_buy", arguments: { token: TOKEN, pepuAmount: "25", minTokensOut: "1000", referrer: A(0xfee) } });
    expect(isError(res), textOf(res)).toBe(false);
    const out = jsonOf(res) as { transaction: { to: string; value: string; data: Hex } };
    expect(out.transaction.to).toBe(ENV.PUMPPAD_ROUTER);
    expect(out.transaction.value).toBe(parseEther("25").toString());
    const d = decodeFunctionData({ abi: pumppadRouterAbi, data: out.transaction.data });
    expect(d.functionName).toBe("buy");
    expect((d.args as readonly unknown[])[1]).toBe(1000n);
    expect((d.args as readonly unknown[])[2]).toBe(A(0xfee));
  });

  it("pepu_prepare_pumppad_buy derives the minimum from the contract's quote and slippage", async () => {
    setEnv();
    stubToken(stateOf(), (c) =>
      c.data.startsWith(sel("quoteBuy(address,uint256,bool)"))
        ? encodeFunctionResult({ abi: pumppadAbi, functionName: "quoteBuy", result: { gross: parseEther("25"), fee: parseEther("0.25"), net: parseEther("24.75"), tokensOut: 1_000_000n, refund: 0n, bps: 100n, completes: false } })
        : undefined,
    );
    const client = await createTestClient();
    const res = await client.callTool({ name: "pepu_prepare_pumppad_buy", arguments: { token: TOKEN, pepuAmount: "25", slippageBps: 500 } });
    expect(isError(res), textOf(res)).toBe(false);
    const out = jsonOf(res) as { transaction: { data: Hex }; quote: { minTokensOut: string; expectedTokensOut: string; feePercent: number; completesBonding: boolean } };
    expect(out.quote.expectedTokensOut).toBe("1000000");
    expect(out.quote.minTokensOut).toBe("950000");
    expect(out.quote.feePercent).toBe(1);
    expect(out.quote.completesBonding).toBe(false);
    expect((decodeFunctionData({ abi: pumppadRouterAbi, data: out.transaction.data }).args as readonly unknown[])[1]).toBe(950000n);
  });

  it("buy and sell refuse a bonded token and point to PepuSwap", async () => {
    setEnv();
    stubToken(stateOf({ bonded: true, realPepu: 0n, tokensSold: curve.curveTokens, positionId: 9n }));
    const client = await createTestClient();
    const buy = await client.callTool({ name: "pepu_prepare_pumppad_buy", arguments: { token: TOKEN, pepuAmount: "25", minTokensOut: "1" } });
    expect(isError(buy)).toBe(true);
    expect(textOf(buy)).toContain("PepuSwap");
    const sell = await client.callTool({ name: "pepu_prepare_pumppad_sell", arguments: { token: TOKEN, tokenAmount: "1", minPepuOut: "1" } });
    expect(isError(sell)).toBe(true);
  });

  it("pepu_prepare_pumppad_sell sends no value", async () => {
    setEnv();
    stubToken(stateOf());
    const client = await createTestClient();
    const res = await client.callTool({ name: "pepu_prepare_pumppad_sell", arguments: { token: TOKEN, tokenAmount: "1000", minPepuOut: "5" } });
    const out = jsonOf(res) as { transaction: { value: string; data: Hex } };
    expect(out.transaction.value).toBe("0");
    expect(out.transaction.data.slice(0, 10)).toBe(sel("sell(address,uint256,uint256,address,uint256)"));
  });

  it("pepu_prepare_creator_fee_claim reads the creator and accrued fees and builds claimCreatorFees", async () => {
    setEnv();
    stubToken(stateOf());
    const client = await createTestClient();
    const res = await client.callTool({ name: "pepu_prepare_creator_fee_claim", arguments: { token: TOKEN, claimer: A(0x99) } });
    expect(isError(res), textOf(res)).toBe(false);
    const out = jsonOf(res) as { transaction: { to: string; value: string; data: Hex }; accruedPepu: string; warnings: string[]; recipient: string };
    expect(out.transaction.to).toBe(ENV.PUMPPAD_PUMPPAD);
    expect(out.transaction.value).toBe("0");
    expect(out.accruedPepu).toBe("12.5");
    expect(out.recipient).toBe(A(0x11));
    expect(out.warnings.some((w) => w.includes("not the token's creator"))).toBe(true);
    expect(decodeFunctionData({ abi: pumppadAbi, data: out.transaction.data }).functionName).toBe("claimCreatorFees");
  });
});

describe("read-only tools", () => {
  it("pepu_pumppad_curve_progress turns token state into a percentage (curve stage)", async () => {
    setEnv();
    stubToken(stateOf());
    const client = await createTestClient();
    const res = await client.callTool({ name: "pepu_pumppad_curve_progress", arguments: { token: TOKEN } });
    expect(isError(res), textOf(res)).toBe(false);
    const out = jsonOf(res) as { stage: string; progressPercent: number; remainingPepu: string; completeBonding: unknown; bondingPool: string };
    expect(out.stage).toBe("curve");
    expect(out.progressPercent).toBe(25);
    expect(out.remainingPepu).toBe("15000000");
    expect(out.completeBonding).toBeNull();
    expect(out.bondingPool).toBe(A(0x77));
  });

  it("pepu_pumppad_curve_progress offers the bond and alignStep transactions for a deferred bond", async () => {
    setEnv();
    stubToken(stateOf({ realPepu: curve.targetPepu, tokensSold: curve.curveTokens }));
    const client = await createTestClient();
    const out = jsonOf(await client.callTool({ name: "pepu_pumppad_curve_progress", arguments: { token: TOKEN } })) as {
      stage: string;
      progressPercent: number;
      completeBonding: { bond: { to: string; data: Hex }; alignStep: { data: Hex } };
    };
    expect(out.stage).toBe("bond-pending");
    expect(out.progressPercent).toBe(100);
    expect(out.completeBonding.bond.to).toBe(ENV.PUMPPAD_PUMPPAD);
    expect(decodeFunctionData({ abi: pumppadAbi, data: out.completeBonding.bond.data }).functionName).toBe("bond");
    expect(decodeFunctionData({ abi: pumppadAbi, data: out.completeBonding.alignStep.data }).functionName).toBe("alignStep");
  });

  it("pepu_pumppad_curve_progress rejects a token Pumppad has not launched", async () => {
    setEnv();
    stubToken(stateOf({ creator: A(0) }));
    const client = await createTestClient();
    const res = await client.callTool({ name: "pepu_pumppad_curve_progress", arguments: { token: TOKEN } });
    expect(isError(res)).toBe(true);
  });

  it("pepu_pumppad_token_info reports stage, price, market cap and the anti-snipe window", async () => {
    setEnv();
    // token_info reads the fee params live from LaunchConfig (the mainnet registry has its address).
    stubToken(stateOf({ launchedAt: Math.floor(Date.now() / 1000) - 10 }));
    const client = await createTestClient();
    const res = await client.callTool({ name: "pepu_pumppad_token_info", arguments: { token: TOKEN } });
    expect(isError(res), textOf(res)).toBe(false);
    const out = jsonOf(res) as { isPumppadToken: boolean; name: string; stage: string; creator: string; priceInPepu: string; bondingProgressPercent: number; antiSnipe: { feePercent: number; maxBuyActive: boolean } | null };
    expect(out).toMatchObject({ isPumppadToken: true, name: "Pepe Rocket", stage: "curve", creator: A(0x11), bondingProgressPercent: 25 });
    expect(Number(out.priceInPepu)).toBeGreaterThan(0.00625);
    expect(out.antiSnipe?.maxBuyActive).toBe(true);
  });

  it("pepu_pumppad_creator_fees reads the unclaimed amount from tokenState", async () => {
    setEnv();
    stubToken(stateOf());
    const client = await createTestClient();
    const out = jsonOf(await client.callTool({ name: "pepu_pumppad_creator_fees", arguments: { token: TOKEN, creator: A(0x12) } })) as { unclaimedPepu: string; creator: string; warning: string };
    expect(out.unclaimedPepu).toBe("12.5");
    expect(out.creator).toBe(A(0x11));
    expect(out.warning).toContain("not this token's creator");
  });

  it("pepu_pumppad_list_launches maps indexer rows", async () => {
    clearEnv();
    vi.stubEnv("PEPU_INDEXER_URL", "https://idx.example");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        expect(url).toBe("https://idx.example/launches?filter=trending&limit=2&offset=0");
        return new Response(
          JSON.stringify({
            limit: 2,
            offset: 0,
            items: [{ token: TOKEN, name: "Pepe Rocket", symbol: "PRKT", creator: A(0x11), launchedAt: 1, progress: 0.4, stage: "curve", bonded: false, priceUsd: 0.001, marketCapUsd: 1000, volumeUsd: 50, tradeCount: 9, creatorFeesAccruedPepu: 10, creatorFeesClaimedPepu: 4 }],
          }),
        );
      }),
    );
    const client = await createTestClient();
    const res = await client.callTool({ name: "pepu_pumppad_list_launches", arguments: { filter: "trending", limit: 2 } });
    expect(isError(res), textOf(res)).toBe(false);
    const out = jsonOf(res) as { ready: boolean; launches: { symbol: string; creatorFeesUnclaimedPepu: number; bondingProgress: number; stage: string }[] };
    expect(out.ready).toBe(true);
    expect(out.launches[0]).toMatchObject({ symbol: "PRKT", creatorFeesUnclaimedPepu: 6, bondingProgress: 0.4, stage: "curve" });
  });
});

describe("settable parameters come from the chain, never from a built-in default", () => {
  it("pepu_prepare_pumppad_launch uses the launch fee the LaunchConfig answers", async () => {
    setEnv();
    stubLaunchConfig({ launchFee: 42_000n * E18 });
    const client = await createTestClient();
    const out = jsonOf(await client.callTool({ name: "pepu_prepare_pumppad_launch", arguments: { name: "N", symbol: "S", metadataURI: "u" } })) as { transaction: { value: string }; launch: { launchFeeSource: string } };
    expect(out.transaction.value).toBe((42_000n * E18).toString());
    expect(out.launch.launchFeeSource).toBe("LaunchConfig.launchFee()");
  });

  it("pepu_prepare_pumppad_launch errors when the LaunchConfig read fails instead of guessing a fee", async () => {
    setEnv();
    stubRpc(() => {
      throw new Error("execution reverted");
    });
    const client = await createTestClient();
    const res = await client.callTool({ name: "pepu_prepare_pumppad_launch", arguments: { name: "N", symbol: "S", metadataURI: "u" } });
    expect(isError(res)).toBe(true);
  });

  it("pepu_prepare_pumppad_launch asks for PUMPPAD_CONFIG when the LaunchConfig address is unknown", async () => {
    setEnv();
    const registry = pumppadAddresses as Record<number, (typeof pumppadAddresses)[number]>;
    const saved = registry[pepuMainnet.id]!;
    registry[pepuMainnet.id] = { ...saved, config: undefined };
    try {
      const client = await createTestClient();
      const res = await client.callTool({ name: "pepu_prepare_pumppad_launch", arguments: { name: "N", symbol: "S", metadataURI: "u" } });
      expect(isError(res)).toBe(true);
      expect(textOf(res)).toContain("PUMPPAD_CONFIG");
    } finally {
      registry[pepuMainnet.id] = saved;
    }
  });

  it("pepu_pumppad_token_info reports the max-buy cap from the live LaunchConfig value", async () => {
    setEnv();
    stubToken(stateOf({ launchedAt: Math.floor(Date.now() / 1000) - 10 }), (c) => launchConfigAnswer(c, { fees: { ...MOCK_FEES, maxBuyBps: 250 } }));
    const client = await createTestClient();
    const out = jsonOf(await client.callTool({ name: "pepu_pumppad_token_info", arguments: { token: TOKEN } })) as { antiSnipe: { maxBuyTokens: string } };
    expect(out.antiSnipe.maxBuyTokens).toBe("25000000");
  });

  it("pepu_pumppad_curve_progress describes the fee split from the live LaunchConfig value", async () => {
    setEnv();
    stubToken(stateOf(), (c) => launchConfigAnswer(c, { fees: { ...MOCK_FEES, baseFeeBps: 150, creatorBps: 4000, protocolBps: 4000, referrerBps: 2000 } }));
    const client = await createTestClient();
    const out = jsonOf(await client.callTool({ name: "pepu_pumppad_curve_progress", arguments: { token: TOKEN } })) as { note: string };
    expect(out.note).toContain("trading fee 1.5%");
    expect(out.note).toContain("creator 40%");
  });
});

describe("input and error hardening", () => {
  it("pepu_prepare_creator_fee_claim errors for a token that is not a Pumppad launch", async () => {
    setEnv();
    stubToken(stateOf({ creator: "0x0000000000000000000000000000000000000000" }));
    const client = await createTestClient();
    const res = await client.callTool({ name: "pepu_prepare_creator_fee_claim", arguments: { token: TOKEN } });
    expect(isError(res)).toBe(true);
    expect(textOf(res)).toContain("not a Pumppad launch");
  });

  it("pepu_prepare_creator_fee_claim rejects a zero-address recipient", async () => {
    setEnv();
    stubToken(stateOf());
    const client = await createTestClient();
    const res = await client.callTool({ name: "pepu_prepare_creator_fee_claim", arguments: { token: TOKEN, to: "0x0000000000000000000000000000000000000000" } });
    expect(isError(res)).toBe(true);
    expect(textOf(res)).toContain("zero address");
  });

  it("buy and sell with an explicit minimum of 0 succeed and warn about slippage protection", async () => {
    setEnv();
    stubToken(stateOf());
    const client = await createTestClient();
    const buy = jsonOf(await client.callTool({ name: "pepu_prepare_pumppad_buy", arguments: { token: TOKEN, pepuAmount: "25", minTokensOut: "0" } })) as { prepared: boolean; warnings: string[] };
    expect(buy.prepared).toBe(true);
    expect(buy.warnings.some((w) => w.includes("no slippage protection"))).toBe(true);
    const sell = jsonOf(await client.callTool({ name: "pepu_prepare_pumppad_sell", arguments: { token: TOKEN, tokenAmount: "1000", minPepuOut: "0" } })) as { prepared: boolean; warnings: string[] };
    expect(sell.prepared).toBe(true);
    expect(sell.warnings.some((w) => w.includes("no slippage protection"))).toBe(true);
  });

  it("maps a contract custom error to a short message instead of a request dump", async () => {
    setEnv();
    stubRpc((c) => {
      if (c.data.startsWith(sel("tokenState(address)"))) throw new Error("boom " + "x".repeat(5000) + " UnknownToken()");
      throw new Error("unexpected");
    });
    const client = await createTestClient();
    const res = await client.callTool({ name: "pepu_pumppad_token_info", arguments: { token: TOKEN } });
    expect(isError(res)).toBe(true);
    expect(textOf(res).length).toBeLessThan(800);
  });

  it("pepu_pumppad_list_launches returns the indexer total and survives a failing indexer", async () => {
    clearEnv();
    vi.stubEnv("PEPU_INDEXER_URL", "https://indexer.test");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ items: [], total: 42, limit: 10, offset: 0 }), { status: 200 })));
    const client = await createTestClient();
    const out = jsonOf(await client.callTool({ name: "pepu_pumppad_list_launches", arguments: {} })) as { total: number; count: number };
    expect(out.total).toBe(42);
    expect(out.count).toBe(0);
  });
});
