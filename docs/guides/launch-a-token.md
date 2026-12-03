# Launch a Token

This guide takes a token from a name and an image to a live Pumppad bonding curve, then trades it, bonds it and claims the creator fees. It uses `@pepu-chain/sdk/pumppad` for calldata and the MCP prepare tools when an agent drives the flow. Nothing here signs or sends for you: every step ends in an unsigned `{ to, data, value }` that the creator's wallet signs.

Read [Pumppad](../contracts/pumppad.md) first for what a launch does and costs: a launch fee, a fixed 1,000,000,000 supply, a bonding curve that bonds into a locked 1% Uniswap V3 pool on PepuSwap, and a trading fee that starts with a higher snipe surcharge and decays to the base fee. The launch fee, bonding target, curve size and every fee are live `LaunchConfig` settings: read them from the chain (`readLaunchConfig`, or the MCP tool `pepu_pumppad_token_info`), they are never constants.

## Prerequisites

- A wallet that holds the launch fee plus any initial buy (a Privy embedded wallet works; see [Social Login and Embedded Wallets](../onboarding/privy-embedded-wallets.md)). Sponsorship pays gas only, not the launch fee.
- The Pumppad addresses: the SDK registry once published, or `PUMPPAD_*` variables (see [Pumppad](../contracts/pumppad.md#addresses)). `isPumppadDeployed(97741)` tells you whether the launch path is ready.
- A growth service base URL (`PEPU_GROWTH_URL`) for metadata upload and sponsor vouchers, and an indexer base URL (`PEPU_INDEXER_URL`) for lists and charts. Both are optional for the on-chain calls.

## Steps

### 1. Upload the metadata

Send the image (up to 1 MB) and the text fields to the growth service. It returns the `metadataURI` the launch needs. Rate limit: 10 uploads per hour per IP.

```ts
import { createGrowthClient } from "@pepu-chain/sdk/pumppad";

const growth = createGrowthClient({ baseUrl: process.env.PEPU_GROWTH_URL!, agent: "my-agent/1.0" });
const form = new FormData();
form.set("name", "Pepe Rocket");
form.set("symbol", "PRKT");
form.set("description", "A rocket for pepes.");
form.set("image", imageBlob, "logo.png");
const { metadataURI } = await growth.uploadMetadata(form);
```

The `agent` option sends the `x-pepu-agent` header, which labels the launch "Launched by" in the metadata. Use it when an AI agent launches on a user's behalf.

### 2. Read the live settings

```ts
import { readLaunchConfig } from "@pepu-chain/sdk/pumppad";

const { launchFee, targetPepu, curveTokens, fees } = await readLaunchConfig(client, config); // all live on-chain values
```

### 3. Build the launch call

```ts
import { buildLaunchCall, randomLaunchSalt } from "@pepu-chain/sdk/pumppad";

const call = buildLaunchCall({
  pumppad,
  launchFee,
  params: { name: "Pepe Rocket", symbol: "PRKT", metadataURI, salt: randomLaunchSalt() },
  initialBuyPepu: 0n,
});
```

`call.value` is the launch fee plus the initial buy. An initial buy is optional: it runs in the same transaction at the base fee (no snipe surcharge) and is capped at `fees.maxInitialBuyBps` of supply (a live setting).

For a free launch, use a sponsor voucher: the creator links X through Privy, posts the share text from `growth.shareIntent`, and `growth.shareVerify({ tweetUrl })` returns a signed voucher. Then build the call with `buildSponsoredLaunchCall` (value is only the initial buy; the SponsorPool pays and burns the fee).

### 4. Sign and send

Send `call` from the creator's wallet. A smart account can send it as a Kernel call; with a session key, pass `allowLaunch: true` to `buildPumppadSessionCalls` so the same session also covers trading. The `Launched` event carries the token address, the bonding target, the curve parameters and the V3 pool address the token will bond into.

### 5. Trade and track

```ts
import { buildBuyCall, deadlineIn, quoteBuy, readTokenInfo } from "@pepu-chain/sdk/pumppad";

const q = await quoteBuy({ client, pumppad, token, pepuIn: 100n * 10n ** 18n });
const buy = buildBuyCall({ router, token, pepuIn: 100n * 10n ** 18n, minTokensOut: q.minTokensOut, deadline: deadlineIn() });

const info = await readTokenInfo({ client, pumppad, config, token });
info?.progress.progressBps; // bonding progress, 0 to 10000
info?.stage; // "curve" | "bond-pending" | "bonded"
```

Selling needs no approval. Early buys are capped per transaction (`fees.maxBuyBps` of supply for `fees.maxBuyWindow` seconds), and the fee is higher during the snipe window (`fees.snipeStartBps` decaying over `fees.snipeDuration` seconds): quote with the amount you intend to send.

### 6. Bonding

The buy that fills the curve is clipped to the room left, the excess is refunded, and the token bonds in the same transaction: the liquidity moves into a full-range 1% Uniswap V3 pool and the position NFT is locked. After that, trade the token on PepuSwap (`/swap?outputCurrency=<token>`); the router reverts. If bonding was deferred (`stage === "bond-pending"`), anyone can complete it with `buildBondCall`, preceded by `buildAlignStepCall` calls if `bond` reverts `NotAligned`.

### 7. Claim creator fees

The creator earns `fees.creatorBps` of the fee on every trade on the curve. Claim at any time; no fee accrues after bonding:

```ts
import { buildClaimCreatorFeesCall } from "@pepu-chain/sdk/pumppad";

const claim = buildClaimCreatorFeesCall({ pumppad, token, to: creatorAddress });
```

## With an AI agent

Install the MCP server ([MCP Server Overview](../mcp/index.md)) and the `pepu-pumppad` skill. The agent drives the flow with these tools, none of which sends a transaction:

| Step | Tool |
|---|---|
| Check the launchpad is live | `pepu_pumppad_list_launches`, `pepu_pumppad_token_info` |
| Build the launch | `pepu_prepare_pumppad_launch` (add `agent` for the AI-agent label) |
| Quote and build a buy or sell | `pepu_prepare_pumppad_buy`, `pepu_prepare_pumppad_sell` |
| Watch bonding, or complete a deferred bond | `pepu_pumppad_curve_progress` |
| See and claim earnings | `pepu_pumppad_creator_fees`, `pepu_prepare_creator_fee_claim` |

The agent returns the unsigned transaction; the user reviews the target, value and decoded intent and signs it in their own wallet. The `/pepu-launch-token` slash command runs the flow.

## What to expect

- A launch is one transaction. The token exists, and trades on its curve, as soon as it is included.
- Curve trades emit Pumppad `Trade` events, not V3 swaps. After bonding, swaps appear on the V3 pool.
- Bonding changes the venue: the curve closes, the 1% pool takes over and there is no creator fee after that.

## Common failures

| Symptom | Cause | Fix |
|---|---|---|
| `PepuNotDeployedError` | Pumppad addresses are not set | Set `PUMPPAD_*` or use the registry once published |
| `InsufficientLaunchFee` | `value` below the launch fee | Rebuild with the live `launchFee` |
| `RangeError` from `validateLaunchParams` | Name, symbol or URI too long | Respect 64, 16 and 512 bytes |
| `InitialBuyTooLarge` | The initial buy exceeds the cap | Lower `initialBuyPepu` |
| `MaxBuyExceeded` | An early buy is above the live max-buy share of supply | Buy less, or wait out the window |
| `CurveComplete` | The curve is full and bonding is deferred | Complete bonding, then trade on PepuSwap |
| Voucher launch reverts | Expired, reused or issued to another wallet | Request a new voucher and send from its creator |

## Related

- [Pumppad](../contracts/pumppad.md)
- [PepuSwap](../contracts/pepuswap.md)
- [Build with an AI Coding Agent in 3 Minutes](../get-started/ai-assisted.md)
