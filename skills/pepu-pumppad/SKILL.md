---
name: pepu-pumppad
description: Launch, trade and integrate Pumppad tokens on Pepe Unchained (PEPU) V2 mainnet (chain 97741) with @pepu-chain/sdk/pumppad. Pumppad is the PepuSwap launchpad (a fixed 1B-supply token, a native-PEPU bonding curve, a base fee with a decaying snipe fee, bonding at a live on-chain PEPU target into a full-range 1% Uniswap V3 pool with a locked LP NFT). Covers the curve math (deriveCurve, quoteCurveBuy), readTokenInfo, quoteBuy and quoteSell, buildLaunchCall and buildSponsoredLaunchCall (EIP-712 sponsor vouchers), buy and sell through the PumppadRouter with a referrer, bonding progress and deferred bonding (buildBondCall, buildAlignStepCall), creator fee claims, Kernel session policies and the paymaster allowlist, the indexer and growth clients and AI-agent launch attribution. Starts from the MCP tools pepu_pumppad_token_info, pepu_pumppad_curve_progress, pepu_prepare_pumppad_launch, pepu_prepare_pumppad_buy and pepu_prepare_creator_fee_claim, which only prepare unsigned transactions. Use for "launch a token", "pump pad", "bonding curve", "buy or sell a launched token", "creator fees", "share to launch".
---

# Launch and trade on Pumppad

Pumppad is the token launchpad of PepuSwap. One transaction creates a token; it trades at once along a bonding curve and bonds when the curve has absorbed its PEPU target: the liquidity then moves into a full-range 1% Uniswap V3 pool whose position NFT is locked, and the token trades on PepuSwap. Everything the skill builds is **unsigned**: the user's wallet (or a session key within its policy) signs and sends.

## When to use

- A user wants to launch a token, buy or sell a launched token, watch bonding, or claim creator fees.
- An app lists launches, shows a token page, or lets users trade with no popup per trade (session key) and no gas (paymaster).
- An AI agent launches or trades on a user's behalf (it prepares; the user signs).
- Not for the legacy Pump Pad (its tokens are recovered through the rescue contracts) and not for plain PepuSwap swaps or a token that has bonded: use `pepu-pepuswap`.

## Chain facts

Chain 97741, mainnet only. Generated facts and addresses: [reference/chain-facts.md](reference/chain-facts.md). Rules: [reference/rules.md](reference/rules.md).

- Supply 1,000,000,000 tokens (18 decimals), fixed in the token bytecode. The only true constants are that supply and the contract's hard bounds.
- Everything else is a live `LaunchConfig` setting the owner can change (through a timelock): the launch fee and its burn share, the bonding target, the tokens sold along the curve (the rest seed the V3 pool), the base fee, the creator / protocol / referrer split, the snipe surcharge and duration, the max-buy cap and window, and the initial-buy cap. NEVER quote a number from memory: read it with `readLaunchConfig(client, config)` (SDK) or `pepu_pumppad_token_info` / `pepu_pumppad_curve_progress` (MCP). Each token snapshots its own target and curve at launch (`readTokenState`). A failed read is an error to report, not a reason to guess. No creator fee after bonding.
- The curve's end price equals the V3 pool's initial price, so there is no jump. The buy that fills the curve is clipped and refunded.
- Liquidity is locked in the `LiquidityLocker` (collect only). The router has a built-in allowance on every PumpToken, so a sell needs no `approve`.
- Pumppad v3.2 (deployed 2026-12-04; governed by a 24h TimelockController whose only proposer and executor is a 2-of-3 Safe; v3.1 is retired: no new launches, its tokens still trade, sell and bond) is deployed on mainnet 97741 (Pumppad `0x0382a0C308062171Ba0577e2b14E0B1E7F05E2C1`, router `0x79922747546FAa425Ed52a2D0bA54a7b966cBB93`); the registry has every address. Check `isPumppadDeployed(chainId)` on other chains; supply addresses with `PUMPPAD_*` variables or overrides. Services: `PEPU_INDEXER_URL`, `PEPU_GROWTH_URL`.

## SDK functions to use

```ts
import {
  isPumppadDeployed, requirePumppadAddresses, resolvePumppadAddresses,
  deriveCurve, quoteCurveBuy, quoteCurveSell, curveSpotPrice, bondingProgress, snipeWindow,
  readTokenInfo, readTokenState, readLaunchConfig, readLaunchFee, readSponsorConfig, quoteBuy, quoteSell, stageOf,
  buildLaunchCall, buildSponsoredLaunchCall, validateLaunchParams, randomLaunchSalt,
  buildBuyCall, buildSellCall, deadlineIn,
  buildClaimCreatorFeesCall, buildBondCall, buildAlignStepCall, buildCollectLpFeesCall,
  voucherTypedData, parseVoucher,
  buildPumppadSessionCalls, pumppadPaymasterAllowlist,
  buildAgentAttribution,
  createIndexerClient, createGrowthClient,
  PepuNotDeployedError,
} from "@pepu-chain/sdk/pumppad";
import { buildKernelSessionPolicies } from "@pepu-chain/sdk/session/kernel";
```

Pure and read-only: nothing here signs or sends. Peer for sessions: the `@zerodev/*` packages (see `pepu-sponsored-session`).

## MCP tools to call first

Read-only:

1. `pepu_pumppad_list_launches` (`filter`: new, trending, about-to-bond, bonded; needs `PEPU_INDEXER_URL`).
2. `pepu_pumppad_token_info` with `token`: on-chain facts, stage and the indexer record.
3. `pepu_pumppad_curve_progress` with `token`: percent to bonding, PEPU remaining, and the bond / alignStep transactions for a deferred bond.
4. `pepu_pumppad_creator_fees` with `token` or `creator`.

Prepare only (return `{ to, data, value }`, never send):

5. `pepu_prepare_pumppad_launch` with `name`, `symbol`, `metadataURI`, optional `initialBuyPepu`, `voucher` and `signature`, and `agent` for AI-agent launches.
6. `pepu_prepare_pumppad_buy` / `pepu_prepare_pumppad_sell` with `token`, an amount, `slippageBps`, optional `referrer`.
7. `pepu_prepare_creator_fee_claim` with `token`.

Each tool answers `ready: false` with the missing contracts and the variables that supply them only when no address is available for the chain (Pumppad v3.2 is live on mainnet, so the registry supplies the addresses unless an override points elsewhere). Report that to the user; do not invent addresses.

## Steps

1. **Check readiness.** Call any read tool. If `ready: false`, stop and tell the user which contracts are missing.
2. **Launch.** Create metadata (growth `POST /metadata`, up to 1 MB image) to get `metadataURI`. Call `pepu_prepare_pumppad_launch`. Show the user the name, symbol, fee, initial buy and total value. For a free launch use a sponsor voucher: `createGrowthClient(...).shareIntent` then `shareVerify` give `{ voucher, signature }`; the sender must be `voucher.creator`; a voucher is single-use. The SponsorPool pays from its own PEPU balance: when it holds less than the launch fee, `launchSponsored` reverts with `InsufficientPoolBalance`, and the tool says so; launch without a voucher and the creator pays the fee. Set `agent: { name, version }` when an agent launches: it adds the `x-pepu-agent` header and a "Launched by" attribute (off-chain only).
3. **Trade.** `pepu_prepare_pumppad_buy` quotes with the contract's `quoteBuy`, derives the minimum out from slippage, and returns the call. `pepu_prepare_pumppad_sell` does the same for sells. The referrer (from a growth referral code) earns the referrer share of the fee (`fees.referrerBps`). After bonding both refuse: trade on PepuSwap with `pepu-pepuswap`.
4. **Track.** `pepu_pumppad_curve_progress`; use the token's own target. If the stage is `bond-pending`, send the returned `bond` transaction (anyone can); if it reverts `NotAligned`, send `alignStep` until it returns true, then `bond` again.
5. **Earn.** `pepu_pumppad_creator_fees`, then `pepu_prepare_creator_fee_claim`. Only the creator can claim.
6. **No popup per trade.** Build the scope with `buildPumppadSessionCalls({ router })` (buy and sell; add `allowLaunch: true, pumppad, maxLaunchValue` for launches (`maxLaunchValue` = live `readLaunchFee` plus the largest initial buy; there is no default); no approvals), pass it to `buildKernelSessionPolicies` with an expiry of 24 hours at most, and follow `pepu-sponsored-session`. The `launch` tuple is dynamic, so the value limit and expiry are the bounds. Add `pumppadPaymasterAllowlist({ pumppad, router }).destinations` to the paymaster allowlist; sponsorship pays gas, not the PEPU being spent.
7. **Show it.** On the curve there are no V3 swaps: chart `Trade` events (the indexer's `/launches/:token/candles`). Display the fee from live data (`readLaunchConfig`, the quote's `feeBps`). After bonding link to PepuSwap.

## Verify

- `isPumppadDeployed(97741)` is true, and `pepu_pumppad_token_info` returns `isPumppadToken: true` for a launched token.
- The prepared call targets the Pumppad (`launch`, `launchSponsored`) or the router (`buy`, `sell`), with `value` equal to the PEPU spent. Compare against `PUMPPAD_SELECTORS`.
- `pepu_explain_tx` on the transaction hash after the user sends it, and `pepu_decode_tx_logs` to see `Launched`, `Trade` and `Bonded`.

## Pitfalls

- Never present a launch or a buy as an investment; tokens can lose all value. Show the fee and the minimum out before signing.
- A voucher is bound to one creator and one use: do not reuse or forward it. A sponsored launch needs a funded SponsorPool; if it is empty, use a paid launch.
- Early buys are capped per transaction and the fee is highest in the first minute: quote the exact amount.
- A bonded token is no longer tradable on the curve: `buy` reverts `AlreadyBonded`.
- The bonding target is snapshotted per token; read it from `tokenState` or the `Launched` event, not a constant.
- The L2 gas estimate excludes the Nitro L1 data cost.
- Do not hand an agent a private key. It prepares; the user signs.

## Never hand-roll

Use `buildLaunchCall`, `buildBuyCall`, `buildSellCall`, `quoteCurveBuy`, `voucherTypedData`, `bondingProgress` and `buildPumppadSessionCalls`. Do not hand-encode the voucher typed data or the selectors, do not re-derive the curve by hand, and do not hard-code addresses.
