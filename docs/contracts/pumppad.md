# Pumppad

Pumppad is the token launchpad of PepuSwap. A creator launches a fixed-supply token in one transaction; it trades immediately along a bonding curve with native PEPU as the quote. When the curve fills, the token bonds: its liquidity moves into a full-range 1% Uniswap V3 pool on PepuSwap and the position NFT is locked forever. This page is the integrator reference: contracts, curve math, calldata builders, readers, bonding, sponsor vouchers, session-key policy, the indexer and growth services, and the MCP tools. For a step-by-step launch flow see [Launch a Token](../guides/launch-a-token.md).

The SDK module is `@pepu-chain/sdk/pumppad`. Nothing in it signs or sends: builders return an unsigned `{ to, data, value }`, readers are `eth_call`s, the curve math is pure BigInt, and the HTTP clients never hold a key.

## How it works

- **Token.** `PumpToken` is an ERC-20 with ERC-2612 permit and burn, 1,000,000,000 tokens (18 decimals) minted once to the Pumppad. No owner, no mint, no pause. Before bonding, transfers to the (predicted) V3 pool or the position manager revert, so nobody can seed the pool early.
- **Bonding curve.** A constant-product curve with virtual reserves sells `curveTokens` of the fixed 1,000,000,000 supply; the rest is reserved for the pool. The start and end prices follow from the bonding target and the curve tokens. The curve ends at exactly the price the V3 pool is seeded at, so there is no price jump at bonding. Both numbers are live `LaunchConfig` settings (`curveSettings()`), snapshotted per token at launch (`tokenState`): read them, do not hardcode them.
- **Bonding progress.** The net PEPU in the curve (buys minus sells, after fees) against the token's own target (`tokenState.targetPepu`, snapshotted from `LaunchConfig.targetPepu()` at launch). The buy that fills the curve is clipped to the room left, the excess is refunded, and the token bonds in the same transaction.
- **Bonded.** The curve is closed. Liquidity sits in a full-range 1% V3 pool whose NFT is owned by the `LiquidityLocker`, which can only collect fees. Trade it on PepuSwap. There is no creator fee after bonding; LP fees go to the treasury and a burn.
- **Fees on the curve.** A base fee on buys and sells, split between creator, protocol (part of it burned) and referrer (no referrer: protocol). A snipe surcharge decays linearly from its start value to the base fee over the snipe duration and is burned. During the max-buy window a single buy may not return more than a set share of supply. Every one of these is a live `LaunchConfig.feeParams()` setting that the owner can change through the timelock: read it with `readLaunchConfig` (`fees`), never hardcode it.
- **Launch fee.** Read it live with `readLaunchFee` / `LaunchConfig.launchFee()`; the burned share is `launchFeeBurnBps()`. A sponsor voucher waives it for the creator; the SponsorPool pays it.
- **Deferred bonding.** If the pool was seeded or poisoned before bonding, the buy still succeeds and the curve stays full (`BondFailed`). Sells stay open. Anyone calls `bond`; if it reverts with `NotAligned`, call `alignStep` until it returns true, then `bond`.

## Contracts

| Registry key | Contract | Role |
|---|---|---|
| `pumppad` | Pumppad | `launch`, `launchSponsored`, trades, quotes, fee buckets, claims, `bond`, `alignStep`, `tokenState` |
| `router` | PumppadRouter | `buy` and `sell` with a referrer; immutable, ownerless |
| `sponsorPool` | SponsorPool | Redeems EIP-712 vouchers and pays the launch fee |
| `locker` | LiquidityLocker | Owns every position NFT; `collect` only |
| `config` | LaunchConfig | Fee, split, snipe, curve and treasury parameters (owner-settable; read them live) |
| `tokenFactory` | TokenFactory | CREATE2 token deployment |
| `burnSink` | BurnSink | Native and token burns with `Burn` events |
| `bonder` | Bonder | Creates and aligns the V3 pool and mints the locked position |

Every PumpToken reports an infinite allowance for the immutable PumppadRouter, so selling needs no `approve`. The router only ever pulls tokens from its own `msg.sender`.

## Addresses

Pumppad v3.2 is deployed on mainnet (chain 97741) on 2026-12-04 (deploy block `10580465`). Its owned contracts (LaunchConfig, SponsorPool, Pumppad, RescueRedeem, RescueRelaunch) are governed by the TimelockController `0x4ee840bAe41B3c857D85D9014d94bb6c50C19434` (24h delay); the 2-of-3 Safe `0x72Bc758793D7605aDA8460fCCef034E6f13cE919` is its only proposer, executor and canceller, and also the treasury and guardian. Every setting change is public on chain for 24 hours before it applies. The earlier Pumppad v3.1 is retired: it accepts no new launches, but its tokens still trade, sell and bond. The registry points at v3.2.

| Contract | Address |
|---|---|
| Pumppad | `0x0382a0C308062171Ba0577e2b14E0B1E7F05E2C1` |
| PumppadRouter | `0x79922747546FAa425Ed52a2D0bA54a7b966cBB93` |
| SponsorPool | `0x2313042BE10998E002372C2955E725819fEbeF19` |
| LiquidityLocker | `0x027059FF31508c1ed3326767a19cb76a925610E9` |
| LaunchConfig | `0xf88576A727fc5A0a13C8b965989F8d66E0c9573c` |
| TokenFactory | `0x48388a537d7014D204cfC3079EA3ce2268eD224A` |
| BurnSink | `0x873312aB9919A73B704D121eBC21B5fD94d6aa11` |
| Bonder | `0x7C4aE62d200f5Abfd525ff405555e8a534Cb730c` |
| RescueRedeem | `0x256a8c1A1b27d14a69a12ED45B065257Dfd36823` |
| RescueRelaunch | `0x18A281f9Cdb2e61A65Fe8BB54485357868999038` |
| TimelockController | `0x4ee840bAe41B3c857D85D9014d94bb6c50C19434` |

On other chains every address is `undefined`. Guard before building calldata, and override addresses with an option or the `PUMPPAD_*` environment variables:

```ts
import { isPumppadDeployed, requirePumppadAddresses, resolvePumppadAddresses } from "@pepu-chain/sdk/pumppad";

isPumppadDeployed(97741); // true once pumppad and router have addresses
const { router } = requirePumppadAddresses(97741, ["router"]); // throws PepuNotDeployedError otherwise
resolvePumppadAddresses(97741, { overrides: { router: "0x..." } });
```

Variables: `PUMPPAD_PUMPPAD`, `PUMPPAD_ROUTER`, `PUMPPAD_SPONSOR_POOL`, `PUMPPAD_LOCKER`, `PUMPPAD_CONFIG`, `PUMPPAD_TOKEN_FACTORY`, `PUMPPAD_BURN_SINK`, `PUMPPAD_BONDER`. The keys equal the ones in the deploy script's `deployments/<tag>-97741.json`.

## Curve math

`curve.ts` mirrors `CurveMath.sol` bit for bit, so a quote needs no RPC:

```ts
import { deriveCurve, quoteCurveBuy, quoteCurveSell, curveSpotPrice, bondingProgress, marketCapPepu, curveFeeBps, readLaunchConfig } from "@pepu-chain/sdk/pumppad";

const { targetPepu, curveTokens, fees } = await readLaunchConfig(client, config); // live on-chain settings
const curve = deriveCurve(targetPepu, curveTokens); // X0, Y0, target, Tc, Tl (for a launched token use curveOf(await readTokenState(...)))
const state = { realPepu: 0n, tokensSold: 0n };
const buy = quoteCurveBuy(curve, state, 1_000n * 10n ** 18n, curveFeeBps(elapsedSeconds, fees));
buy.tokensOut; buy.fee; buy.completes; buy.refund;
const price = curveSpotPrice(curve, state); // PEPU wei per whole token
marketCapPepu(price); // fully diluted, PEPU wei
bondingProgress({ realPepu: state.realPepu, targetPepu: curve.targetPepu, feeBps: fees.baseFeeBps }); // { progressBps, remainingPepu, grossToFill, ... }
```

The helpers take the live values as arguments (`curveFeeBps`, `splitTradeFee`, `snipeWindow` need the `fees` from `readLaunchConfig`; `bondingProgress` needs the fee bps); the SDK ships no default for any settable parameter.

`quoteCurveSell`, `curveTokensOut`, `curvePepuOut`, `splitTradeFee` (the creator / referrer / treasury / burn split of a fee), `snipeWindow` (decaying fee and max-buy cap at an elapsed time) and `minOutWithSlippage` complete the set. Rounding favours the pool (ceil on fees and inputs, floor on payouts), exactly like the contract.

## Read the chain

```ts
import { readTokenInfo, readTokenState, readLaunchConfig, quoteBuy, quoteSell, stageOf } from "@pepu-chain/sdk/pumppad";

const info = await readTokenInfo({ client, pumppad, config, token }); // null when the token was not launched here; fee settings are read live from `config`
info.stage; // "curve" | "bond-pending" | "bonded"
info.progress.progressBps; info.priceWei; info.marketCapWei; info.snipe; info.bondingPool;

const q = await quoteBuy({ client, pumppad, token, pepuIn: 100n * 10n ** 18n, slippageBps: 100 }); // Pumppad.quoteBuy
q.minTokensOut; q.completes;
```

`quoteBuy` and `quoteSell` call the contract's own `quoteBuy` / `quoteSell`, so fee, snipe fee and clipping are exact at the current block. `readTokenState` returns `tokenState` with named fields (`realPepu`, `tokensSold`, `bonded`, `creatorFees`, `positionId`, ...). `readLaunchConfig` returns every `LaunchConfig` parameter read live: launch fee and its burn share, bonding target, curve tokens, treasury, LP-fee split, bond swap cap and the fee, split, snipe and max-buy parameters. `readSponsorConfig` returns the SponsorPool per-address cap and daily budget. A failed read rejects: nothing falls back to a default.

## Launch

```ts
import { buildLaunchCall, randomLaunchSalt } from "@pepu-chain/sdk/pumppad";

const call = buildLaunchCall({
  pumppad,
  launchFee, // await readLaunchFee(client, config): the live LaunchConfig.launchFee()
  params: { name: "Pepe Rocket", symbol: "PRKT", metadataURI, salt: randomLaunchSalt() },
  initialBuyPepu: 500n * 10n ** 18n, // optional; on top of the fee
});
// call.value = launchFee + initialBuyPepu
```

Limits (bytes): name 64, symbol 16, metadata URI 512. `validateLaunchParams` checks them. The initial buy runs in the same transaction at the base fee (no snipe surcharge), is exempt from the per-transaction max-buy cap, and is capped at `maxInitialBuyBps` of supply (live, `readLaunchConfig`). The token address is predictable with `Pumppad.predictToken(creator, salt, name, symbol)`.

### Sponsored launch

`buildSponsoredLaunchCall` takes a voucher and its signature from the growth service. `value` is only the initial buy; `msg.sender` must equal `voucher.creator`; each voucher is single-use, with a per-creator lifetime cap and a daily budget.

**When the SponsorPool is empty.** The SponsorPool pays the launch fee from its own PEPU balance. `launchSponsored` reverts with `InsufficientPoolBalance(balance, fee)` when the pool holds less than the fee, and with `DailyBudgetExceeded` when the day's budget is spent; the voucher is not consumed by a reverted transaction. The ordinary `launch` does not touch the pool: the creator pays the launch fee as `value`, so launches keep working while the pool is empty. Read the pool balance (`getBalance(sponsorPool)`) before offering a free launch, and fall back to `buildLaunchCall`. `pepu_prepare_pumppad_launch` checks the balance when a voucher is supplied and says so instead of preparing a call that would revert.

```ts
import { buildSponsoredLaunchCall, parseVoucher } from "@pepu-chain/sdk/pumppad";

const { voucher, signature } = await growth.shareVerify({ tweetUrl });
const call = buildSponsoredLaunchCall({ pumppad, params, voucher: parseVoucher(voucher), signature });
```

The voucher is EIP-712 typed data: domain `{ name: "PumppadSponsor", version: "1", chainId, verifyingContract: <SponsorPool> }`, type `Voucher(address creator,uint256 nonce,uint256 expiry,uint256 campaignId,uint256 maxLaunchFee)`, signature `r || s || v`. `voucherTypedData` and `voucherDigest` build it identically to the backend signer (and to `SponsorPool.digest`); signing stays on the backend.

### Agent attribution

`buildAgentAttribution({ name, version })` returns the value for the `x-pepu-agent` header and a "Launched by" metadata attribute. It is an off-chain label recorded by the growth service; nothing about it goes on chain.

## Trade

```ts
import { buildBuyCall, buildSellCall, deadlineIn } from "@pepu-chain/sdk/pumppad";

const buy = buildBuyCall({ router, token, pepuIn, minTokensOut: q.minTokensOut, referrer, deadline: deadlineIn() });
const sell = buildSellCall({ router, token, tokensIn, minPepuOut: sq.minPepuOut, deadline: deadlineIn() });
```

`buy` sends the PEPU as `value`; all outputs (tokens, PEPU, refunds) go to the sender. The `referrer` earns the referrer share of the fee (`fees.referrerBps`); resolve a referral code with the growth client. A self-referral earns nothing. All entry points are `msg.sender` based, so smart accounts and session keys work. After bonding the router reverts: use the PepuSwap builders.

## Bonding

```ts
import { buildBondCall, buildAlignStepCall, buildCollectLpFeesCall } from "@pepu-chain/sdk/pumppad";

if (info.stage === "bond-pending") {
  buildBondCall({ pumppad, token }); // permissionless; reverts NotAligned when the pool needs alignment
  buildAlignStepCall({ pumppad, token }); // repeat until it returns true (eth_call), then bond
}
buildCollectLpFeesCall({ locker, positionId: info.state.positionId }); // permissionless: LP fees to treasury / burn
```

`alignStep` is bounded (a fixed tick budget per call). It reverts `AlignBudgetExhausted` when the front-run wall is deeper than the alignment cap; holders can sell in the meantime. Decode `NotAligned` and friends with `bonderAbi`.

## Creator fees

The creator of a token earns the creator share of every trade on the curve (`fees.creatorBps` of the fee), accrued in the Pumppad and claimable at any time, only by the creator. Claims are pull-based so a reverting recipient cannot block trading.

```ts
import { buildClaimCreatorFeesCall } from "@pepu-chain/sdk/pumppad";

const claim = buildClaimCreatorFeesCall({ pumppad, token, to: creator });
```

Read the accrued amount from `readTokenState(...).creatorFees`. The creator role moves in two steps (`buildProposeCreatorCall`, `buildAcceptCreatorCall`). Referrers claim with `buildClaimReferrerFeesCall`.

## Session keys and the paymaster

`buildPumppadSessionCalls` returns the Kernel session scope: `PumppadRouter.buy` (value-capped) and `PumppadRouter.sell`, plus `Pumppad.launch` when `allowLaunch: true`. No approvals (the router allowance is built in), no claims, no transfers.

```ts
import { buildPumppadSessionCalls } from "@pepu-chain/sdk/pumppad";
import { buildKernelSessionPolicies } from "@pepu-chain/sdk/session/kernel";

const policies = buildKernelSessionPolicies({
  calls: buildPumppadSessionCalls({ router, maxTradeValue: 25_000n * 10n ** 18n }),
  validUntil: Math.floor(Date.now() / 1000) + 86_400,
});
```

| Call | Value limit |
|---|---|
| `PumppadRouter.buy` | per-trade cap (`maxTradeValue`, your choice; default 25,000 PEPU) |
| `PumppadRouter.sell` | 0 |
| `Pumppad.launch` (opt in) | `maxLaunchValue`: the live launch fee (`readLaunchFee`) plus the largest initial buy you allow; required, no default |

The `launch` tuple is dynamic, so the call policy cannot inspect it: the value limit and the expiry are the bounds. Use a 24-hour expiry at most. `launchSponsored`, claims, `bond` and `alignStep` are not in the scope.

Paymaster allowlist: `pumppadPaymasterAllowlist({ pumppad, router })` returns the destinations to add to the policy service's `config/allowlist.json` and the Pumppad app's `allowedDestinations`, with the selectors for the audit trail. The service is destination-only; selectors are enforced on chain by the call policy. Sponsorship pays gas only: the PEPU being spent must already be in the account. Size per-user caps above `SESSION_GAS_RESERVATION_PEPU` (about 20.5 PEPU for the first operation, 6.9 after).

## Indexer and growth services

Two HTTP services sit around the contracts. Both take a configurable base URL; neither has a public default yet.

```ts
import { createGrowthClient, createIndexerClient } from "@pepu-chain/sdk/pumppad";

const indexer = createIndexerClient({ baseUrl: process.env.PEPU_INDEXER_URL! });
const { items } = await indexer.listLaunches({ filter: "trending", limit: 10 });

const growth = createGrowthClient({ baseUrl: process.env.PEPU_GROWTH_URL!, getAuthToken: () => privyAccessToken });
const referrer = (await growth.resolveReferral("CODE")).referrer;
```

| Service | Routes the client wraps |
|---|---|
| Indexer (read-only) | `/launches`, `/launches/:token`, `/launches/:token/trades`, `/launches/:token/candles`, `/creators/:address`, `/leaderboards/:kind`, `/tokens/:address`, `/pools/:id`, `/stats/overview` |
| Growth | `/share/intent`, `/share/verify`, `/share/voucher/:code`, `/ref/:code`, `/ref/me`, `/ref/attribute`, `/leaderboard/*`, `/metadata` |

Authenticated growth routes need a Privy access token. `resolveServiceUrls` reads `PEPU_INDEXER_URL` and `PEPU_GROWTH_URL`.

## MCP tools

| Tool | Kind |
|---|---|
| `pepu_pumppad_token_info`, `pepu_pumppad_list_launches`, `pepu_pumppad_curve_progress`, `pepu_pumppad_creator_fees` | Read-only |
| `pepu_prepare_pumppad_launch`, `pepu_prepare_pumppad_buy`, `pepu_prepare_pumppad_sell`, `pepu_prepare_creator_fee_claim` | Prepare only: unsigned calldata, never sent |

All answer `ready: false` with the missing contracts and the variables that supply them while Pumppad has no published addresses. `pepu_pumppad_curve_progress` also returns the unsigned `bond` and `alignStep` transactions for a deferred bond. See [Tool Reference](../mcp/tools.md).

## Common failures

| Symptom | Cause | Fix |
|---|---|---|
| `PepuNotDeployedError` | A Pumppad address is `undefined` | Set the override or the `PUMPPAD_*` variable |
| `InsufficientLaunchFee` on launch | `value` is below the live launch fee | Read `LaunchConfig.launchFee()` |
| `LaunchesPausedError` | The owner or guardian paused new launches (trading and claims still work) | Retry later |
| `MaxBuyExceeded` | An early buy would return more than the live max-buy share of supply | Buy less, or wait out the max-buy window (`fees.maxBuyWindow`) |
| `Slippage` | Output fell below `minOut` (the snipe fee is high in the first minute) | Re-quote and retry |
| `CurveComplete` on buy | The curve is full and bonding is deferred | Call `bond` (see Bonding) |
| `AlreadyBonded` | The token bonded | Trade on PepuSwap |
| `NotCreator` on claim | The sender is not the token's creator | Claim from the creator wallet |
| Sponsored launch reverts | Expired, reused or other-creator voucher, or the pool budget is spent | Request a new voucher; sign with the voucher's creator |
| `InsufficientPoolBalance` | The SponsorPool holds less PEPU than the launch fee | Launch with `buildLaunchCall` and pay the fee, or retry once the pool is funded |

## Related

- [Launch a Token](../guides/launch-a-token.md)
- [PepuSwap](pepuswap.md)
- [Session Keys](../onboarding/session-keys.md) and [Sponsored Session in One Flow](../recipes/sponsored-session.md)
