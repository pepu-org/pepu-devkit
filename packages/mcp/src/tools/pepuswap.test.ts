import { decodeFunctionData, encodeAbiParameters, encodeFunctionResult, getAddress, parseAbi, parseEther, type Address, type Hex } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pepuswapAddresses, positionManagerAbi, quoterV2Abi, swapRouter02Abi, v3FactoryAbi, v3PoolAbi } from "@pepu-chain/sdk/pepuswap";
import { createTestClient, isError, jsonOf, textOf } from "../test-helpers.js";

const TOKEN: Address = getAddress("0x00000000000000000000000000000000000abc01");
const POOL: Address = getAddress("0x00000000000000000000000000000000000000f1");
const ME: Address = getAddress("0x00000000000000000000000000000000000000a1");
const Q96 = 1n << 96n;

const multicall3Abi = parseAbi([
  "function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)",
]);
const erc20 = parseAbi(["function decimals() view returns (uint8)"]);

let poolLiquidity = 10n ** 20n;
afterEach(() => {
  poolLiquidity = 10n ** 20n;
  vi.unstubAllGlobals();
});

type Call = { to: string; data: Hex };

/** WPEPU/TOKEN has only a 0.3% pool (tick 0); the quoter returns 2 TOKEN per PEPU. */
function ethCall(c: Call): Hex {
  const to = c.to.toLowerCase();
  if (to === pepuswapAddresses.multicall3.toLowerCase()) {
    const { args } = decodeFunctionData({ abi: multicall3Abi, data: c.data });
    const calls = (args?.[0] ?? []) as readonly { target: Address; callData: Hex }[];
    const results = calls.map((k) => {
      const t = k.target.toLowerCase();
      if (t === pepuswapAddresses.factory.toLowerCase()) {
        const d = decodeFunctionData({ abi: v3FactoryAbi, data: k.callData });
        const [a, b, fee] = d.args as [Address, Address, number];
        const direct = [a, b].map((x) => x.toLowerCase()).includes(TOKEN.toLowerCase()) && [a, b].map((x) => x.toLowerCase()).includes(pepuswapAddresses.wpepu.toLowerCase());
        const pool = direct && fee === 3000 ? POOL : "0x0000000000000000000000000000000000000000";
        return { success: true, returnData: encodeFunctionResult({ abi: v3FactoryAbi, functionName: "getPool", result: pool }) };
      }
      const d = decodeFunctionData({ abi: v3PoolAbi, data: k.callData });
      if (d.functionName === "liquidity") return { success: true, returnData: encodeFunctionResult({ abi: v3PoolAbi, functionName: "liquidity", result: poolLiquidity }) };
      return { success: true, returnData: encodeFunctionResult({ abi: v3PoolAbi, functionName: "slot0", result: [Q96, 0, 0, 1, 1, 0, true] }) };
    });
    return encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result: results });
  }
  if (to === pepuswapAddresses.quoterV2.toLowerCase()) {
    const d = decodeFunctionData({ abi: quoterV2Abi, data: c.data });
    const amt = d.args?.[1] as bigint;
    const result = d.functionName === "quoteExactInput" ? amt * 2n : amt / 2n;
    return encodeAbiParameters([{ type: "uint256" }, { type: "uint160[]" }, { type: "uint32[]" }, { type: "uint256" }], [result, [], [], 120_000n]);
  }
  return encodeFunctionResult({ abi: erc20, functionName: "decimals", result: 18 });
}

function stubRpc(): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
      const body = JSON.parse(String(init?.body)) as { id: number; method: string; params: [Call] } | { id: number; method: string; params: [Call] }[];
      const answer = (b: { id: number; method: string; params: [Call] }) => {
        if (b.method === "eth_chainId") return { jsonrpc: "2.0", id: b.id, result: "0x17dcd" };
        if (b.method !== "eth_call") throw new Error(`unexpected RPC method ${b.method}`);
        return { jsonrpc: "2.0", id: b.id, result: ethCall(b.params[0]) };
      };
      return new Response(JSON.stringify(Array.isArray(body) ? body.map(answer) : answer(body)), { status: 200 });
    }),
  );
}

describe("PepuSwap V3 tools", () => {
  it("pepu_pepuswap_quote returns the best route, minimum out and price impact", async () => {
    stubRpc();
    const client = await createTestClient();
    const res = await client.callTool({ name: "pepu_pepuswap_quote", arguments: { tokenIn: "PEPU", tokenOut: TOKEN, amount: "10", slippageBps: 100 } });
    expect(isError(res), textOf(res)).toBe(false);
    const out = jsonOf(res) as { routeFound: boolean; route: { feesBps: number[] }; amountOut: string; minAmountOut: string; nativeIn: boolean };
    expect(out.routeFound).toBe(true);
    expect(out.route.feesBps).toEqual([30]);
    expect(out.amountOut).toBe(parseEther("20").toString());
    expect(out.minAmountOut).toBe(parseEther("19.8").toString());
    expect(out.nativeIn).toBe(true);
  });

  it("pepu_prepare_pepuswap_swap builds a router multicall with value for native input", async () => {
    stubRpc();
    const client = await createTestClient();
    const res = await client.callTool({ name: "pepu_prepare_pepuswap_swap", arguments: { tokenIn: "PEPU", tokenOut: TOKEN, amount: "10", recipient: ME } });
    expect(isError(res), textOf(res)).toBe(false);
    const out = jsonOf(res) as { transaction: { to: string; value: string; data: Hex }; prerequisites: unknown[] };
    expect(out.transaction.to).toBe(pepuswapAddresses.swapRouter02);
    expect(out.transaction.value).toBe(parseEther("10").toString());
    expect(decodeFunctionData({ abi: swapRouter02Abi, data: out.transaction.data }).functionName).toBe("multicall");
    expect(out.prerequisites).toEqual([]);
  });

  it("pepu_prepare_pepuswap_swap returns an exact-amount approval for ERC-20 input", async () => {
    stubRpc();
    const client = await createTestClient();
    const res = await client.callTool({ name: "pepu_prepare_pepuswap_swap", arguments: { tokenIn: TOKEN, tokenOut: "PEPU", amount: "4", recipient: ME } });
    expect(isError(res), textOf(res)).toBe(false);
    const out = jsonOf(res) as { transaction: { value: string }; prerequisites: { transaction: { to: string } }[] };
    expect(out.transaction.value).toBe("0");
    expect(out.prerequisites).toHaveLength(1);
    expect(out.prerequisites[0]?.transaction.to).toBe(TOKEN);
  });

  it("pepu_pepuswap_pool_info lists only the pools that exist", async () => {
    stubRpc();
    const client = await createTestClient();
    const res = await client.callTool({ name: "pepu_pepuswap_pool_info", arguments: { tokenA: "PEPU", tokenB: TOKEN } });
    expect(isError(res), textOf(res)).toBe(false);
    const out = jsonOf(res) as { pools: { fee: number; pool: string }[] };
    expect(out.pools.map((p) => p.fee)).toEqual([3000]);
    expect(out.pools[0]?.pool).toBe(POOL);
  });

  it("rejects swapping an asset for itself", async () => {
    const client = await createTestClient();
    const res = await client.callTool({ name: "pepu_pepuswap_quote", arguments: { tokenIn: "PEPU", tokenOut: pepuswapAddresses.wpepu, amount: "1" } });
    expect(isError(res)).toBe(true);
    expect(textOf(res)).toContain("same asset");
  });

  it("pepu_prepare_pepuswap_swap rejects the zero address as recipient", async () => {
    stubRpc();
    const client = await createTestClient();
    const res = await client.callTool({ name: "pepu_prepare_pepuswap_swap", arguments: { tokenIn: "PEPU", tokenOut: TOKEN, amount: "10", recipient: "0x0000000000000000000000000000000000000000" } });
    expect(isError(res)).toBe(true);
    expect(textOf(res)).toContain("zero address");
  });

  it("pepu_prepare_pepuswap_swap accepts a minimum out of 0 and warns", async () => {
    stubRpc();
    const client = await createTestClient();
    const res = await client.callTool({ name: "pepu_prepare_pepuswap_swap", arguments: { tokenIn: "PEPU", tokenOut: TOKEN, amount: "10", recipient: ME, minAmountOut: "0" } });
    expect(isError(res), textOf(res)).toBe(false);
    const out = jsonOf(res) as { prepared: boolean; warnings: string[] };
    expect(out.prepared).toBe(true);
    expect(out.warnings.some((w) => w.includes("no slippage protection"))).toBe(true);
  });

  it("quote and pool_info flag a dust pool with a warning", async () => {
    stubRpc();
    poolLiquidity = 10n ** 12n;
    const client = await createTestClient();
    const quote = jsonOf(await client.callTool({ name: "pepu_pepuswap_quote", arguments: { tokenIn: "PEPU", tokenOut: TOKEN, amount: "0.001" } })) as { warnings?: string[] };
    expect(quote.warnings?.[0]).toContain("very low liquidity");
    const info = jsonOf(await client.callTool({ name: "pepu_pepuswap_pool_info", arguments: { tokenA: "PEPU", tokenB: TOKEN } })) as { pools: { lowLiquidity: boolean; warning?: string }[]; warnings?: string[] };
    expect(info.pools[0]?.lowLiquidity).toBe(true);
    expect(info.warnings).toHaveLength(1);
  });

  it("pepu_pepuswap_positions pages with limit and offset and reports the total", async () => {
    const pm = pepuswapAddresses.positionManager.toLowerCase();
    const indices: bigint[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
        const body = JSON.parse(String(init?.body)) as { id: number; method: string; params: [Call] } | { id: number; method: string; params: [Call] }[];
        const answer = (b: { id: number; method: string; params: [Call] }) => {
          if (b.method === "eth_chainId") return { jsonrpc: "2.0", id: b.id, result: "0x17dcd" };
          const c = b.params[0];
          if (c.to.toLowerCase() === pepuswapAddresses.multicall3.toLowerCase()) {
            const { args } = decodeFunctionData({ abi: multicall3Abi, data: c.data });
            const calls = (args?.[0] ?? []) as readonly { target: Address; callData: Hex }[];
            const results = calls.map((k) => {
              if (k.target.toLowerCase() === pm) {
                const d = decodeFunctionData({ abi: positionManagerAbi, data: k.callData });
                if (d.functionName === "tokenOfOwnerByIndex") {
                  indices.push(d.args?.[1] as bigint);
                  return { success: true, returnData: encodeFunctionResult({ abi: positionManagerAbi, functionName: "tokenOfOwnerByIndex", result: 1000n + (d.args?.[1] as bigint) }) };
                }
                return { success: true, returnData: encodeFunctionResult({ abi: positionManagerAbi, functionName: "positions", result: [0n, ME, TOKEN, pepuswapAddresses.wpepu, 3000, -60, 60, 5n, 0n, 0n, 0n, 0n] }) };
              }
              if (k.target.toLowerCase() === pepuswapAddresses.factory.toLowerCase()) return { success: true, returnData: encodeFunctionResult({ abi: v3FactoryAbi, functionName: "getPool", result: "0x0000000000000000000000000000000000000000" }) };
              return { success: false, returnData: "0x" as Hex };
            });
            return { jsonrpc: "2.0", id: b.id, result: encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result: results }) };
          }
          const d = decodeFunctionData({ abi: positionManagerAbi, data: c.data });
          if (d.functionName === "balanceOf") return { jsonrpc: "2.0", id: b.id, result: encodeFunctionResult({ abi: positionManagerAbi, functionName: "balanceOf", result: 334n }) };
          return { jsonrpc: "2.0", id: b.id, error: { code: 3, message: "execution reverted" } };
        };
        return new Response(JSON.stringify(Array.isArray(body) ? body.map(answer) : answer(body)), { status: 200 });
      }),
    );
    const client = await createTestClient();
    const res = await client.callTool({ name: "pepu_pepuswap_positions", arguments: { owner: ME, limit: 2, offset: 330 } });
    expect(isError(res), textOf(res)).toBe(false);
    const out = jsonOf(res) as { total: number; count: number; offset: number; nextOffset: number | null; positions: { tokenId: string }[] };
    expect(out.total).toBe(334);
    expect(out.count).toBe(2);
    expect(out.nextOffset).toBe(332);
    expect(out.positions.map((p) => p.tokenId)).toEqual(["1330", "1331"]);
    expect(indices).toEqual([330n, 331n]);
  });
});
