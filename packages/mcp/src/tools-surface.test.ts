import { describe, expect, it } from "vitest";
import { createTestClient } from "./test-helpers.js";

/** Each new tool description must name the SDK function it uses. */
const SDK_FUNCTION: Record<string, string> = {
  pepu_bundler_health: "probeBundler",
  pepu_paymaster_health: "probePaymaster",
  pepu_sponsorship_status: "checkSponsorship",
  pepu_project_balance: "readProject",
  pepu_explain_error: "explainError",
  pepu_explain_tx: "userOpEventFromReceipt",
  pepu_decode_tx_logs: "explorerLinks",
  pepu_list_templates: "TEMPLATE_REQUIREMENTS",
  pepu_scaffold_app: "checkPepuEnv",
  pepu_check_env: "checkPepuEnv",
  pepu_check_privy_config: "checkPrivyDashboardConfig",
  pepu_generate_authorization_key: "generatePrivyAuthorizationKey",
  pepu_session_policy: "buildSessionPolicy",
  pepu_encode_calls: "encodeAggregate3",
  pepu_prepare_project_tx: "configureProject",
  pepu_get_docs: "docs",
  pepu_sdk_snippet: "@pepu-chain/sdk",
  pepu_sdk_exports: "@pepu-chain/sdk",
  pepu_pepuswap_quote: "quoteBestRoute",
  pepu_pepuswap_pool_info: "fetchPools",
  pepu_pepuswap_positions: "readPositions",
  pepu_pumppad_token_info: "readTokenInfo",
  pepu_pumppad_list_launches: "createIndexerClient",
  pepu_pumppad_curve_progress: "bondingProgress",
  pepu_pumppad_creator_fees: "readTokenState",
  pepu_prepare_pumppad_launch: "buildLaunchCall",
  pepu_prepare_pumppad_buy: "buildBuyCall",
  pepu_prepare_pumppad_sell: "buildSellCall",
  pepu_prepare_pepuswap_swap: "buildSwap",
  pepu_prepare_creator_fee_claim: "buildClaimCreatorFeesCall",
};

/** Tools that return unsigned transactions: read-only, never send, never sign. */
const PREPARE_ONLY = ["pepu_prepare_creator_fee_claim", "pepu_prepare_pepuswap_swap", "pepu_prepare_pumppad_buy", "pepu_prepare_pumppad_launch", "pepu_prepare_pumppad_sell"];

describe("tool surface", () => {
  it("lists 45 uniquely named tools, each with all four annotations", async () => {
    const client = await createTestClient();
    const { tools } = await client.listTools();
    expect(tools.length).toBe(45);
    expect(new Set(tools.map((t) => t.name)).size).toBe(45);
    for (const t of tools) {
      expect(t.annotations?.readOnlyHint, t.name).toBeTypeOf("boolean");
      expect(t.annotations?.destructiveHint, t.name).toBeTypeOf("boolean");
      expect(t.annotations?.idempotentHint, t.name).toBeTypeOf("boolean");
      expect(t.annotations?.openWorldHint, t.name).toBeTypeOf("boolean");
    }
  });

  it("every new tool description names its SDK function", async () => {
    const client = await createTestClient();
    const { tools } = await client.listTools();
    for (const [name, fn] of Object.entries(SDK_FUNCTION)) {
      const tool = tools.find((t) => t.name === name);
      expect(tool, name).toBeDefined();
      expect(tool?.description, name).toContain(fn);
    }
  });

  it("only the two write tools are not read-only, and neither is destructive", async () => {
    const client = await createTestClient();
    const { tools } = await client.listTools();
    const writers = tools.filter((t) => t.annotations?.readOnlyHint === false);
    expect(writers.map((t) => t.name).sort()).toEqual(["pepu_generate_authorization_key", "pepu_scaffold_app"]);
    for (const t of writers) expect(t.annotations?.destructiveHint).toBe(false);
  });

  it("the PepuSwap and Pumppad prepare tools only prepare: read-only, named as such, and say they never sign", async () => {
    const client = await createTestClient();
    const { tools } = await client.listTools();
    for (const name of PREPARE_ONLY) {
      const tool = tools.find((t) => t.name === name);
      expect(tool, name).toBeDefined();
      expect(tool?.annotations?.readOnlyHint, name).toBe(true);
      expect(tool?.description, name).toMatch(/never (send|sign)|never signs/i);
    }
  });

  it("serves resources and prompts", async () => {
    const client = await createTestClient();
    const { resources } = await client.listResources();
    const uris = resources.map((r) => r.uri);
    expect(uris).toContain("pepu://chain-facts");
    expect(uris).toContain("pepu://addresses");
    expect(uris).toContain("pepu://sdk/exports");
    expect(uris.some((u) => u.startsWith("pepu://docs/"))).toBe(true);
    expect(JSON.stringify(await client.readResource({ uri: "pepu://chain-facts" }))).toContain("97741");
    expect(JSON.stringify(await client.readResource({ uri: "pepu://addresses" }))).toContain("paymasterV2");
    expect(JSON.stringify(await client.readResource({ uri: "pepu://docs/onboarding/session-keys" })).length).toBeGreaterThan(500);
    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name).sort()).toEqual(["add-google-login", "add-session", "add-sponsored-session", "add-sponsorship", "debug-tx", "new-pepu-app"]);
    const p = await client.getPrompt({ name: "debug-tx", arguments: { hash: "0x" + "ab".repeat(32) } });
    expect(JSON.stringify(p)).toContain("pepu_explain_tx");
  });
});
