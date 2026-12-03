---
name: pepu-pepuswap
description: Quote, swap and manage liquidity on PepuSwap, the Uniswap V3 DEX on Pepe Unchained (PEPU) V2 mainnet (chain 97741), with @pepu-chain/sdk/pepuswap. Covers the address book (Factory, SwapRouter02, QuoterV2, NonfungiblePositionManager, TickLens, WPEPU, USDC, USDT), quoteBestRoute across the four fee tiers and two hops, buildSwap through the router multicall with native PEPU in and out, exact-amount approvals, positions (readPositions, buildMint, buildIncreaseLiquidity, buildDecreaseLiquidity, buildCollect), tick and liquidity math, and Kernel session policies for trading. Starts from the MCP tools pepu_pepuswap_quote, pepu_pepuswap_pool_info, pepu_pepuswap_positions and pepu_prepare_pepuswap_swap, which never send. Use for "swap on PepuSwap", "quote a pool", "best route", "add liquidity", "my positions", "add PepuSwap to my app".
---

# Swap and manage liquidity on PepuSwap

PepuSwap is Uniswap V3 on Pepe Unchained V2: every contract is byte-identical to canonical Uniswap V3. This skill builds unsigned calls and read-only quotes; the user's wallet signs.

## When to use

- A user or app wants a PepuSwap quote, pool state, a swap transaction or a liquidity position.
- An app wants trading with a session key or sponsored gas.

## Chain facts

Chain 97741, mainnet only. Generated facts and addresses: [reference/chain-facts.md](reference/chain-facts.md). Rules: [reference/rules.md](reference/rules.md).

- Native PEPU is not a pool token: pools hold WPEPU (`0xF9Cf4A16d26979b929Be7176bAc4e7084975FCB8`). Pass WPEPU to the quoter and the route; the router wraps and unwraps.
- Fee tiers: 100, 500, 3000, 10000 (tick spacing 1, 10, 60, 200).
- SwapRouter02 has no Permit2 support: approve the exact amount to the router with a classic `approve`.
- The SDK address book is `pepuswapAddresses`; `pepuswapMatchesRegistry()` checks it against `dex.ts`.

## SDK functions to use

```ts
import {
  pepuswapAddresses, quoteBestRoute, buildSwap, buildApprove, applySlippageDown, applySlippageUp,
  readPositions, buildMint, buildIncreaseLiquidity, buildDecreaseLiquidity, buildCollect,
  getSqrtRatioAtTick, nearestUsableTick, buildPepuswapSessionCalls,
} from "@pepu-chain/sdk/pepuswap";

const { best } = await quoteBestRoute({ client, mode: "exactIn", tokenIn: pepuswapAddresses.wpepu, tokenOut: usdc, amount });
const call = buildSwap({ mode: "exactIn", route: best.route, recipient, amount, limit: applySlippageDown(best.amountOut, 100), nativeIn: true, deadline });
```

- `quoteBestRoute` drops routes through missing or empty pools before it calls QuoterV2, then returns the best route and all alternatives with price impact.
- `buildSwap` always wraps the swap in `multicall(deadline, ...)`. Native out adds `unwrapWETH9`; native in with exact-out adds `refundETH`.
- `buildDecreaseLiquidity` collects in the same multicall by default and can `burn` the NFT.

## Rules

- Never sign or send in an agent: return the unsigned `{ to, data, value }`.
- Show the route, the minimum out (or maximum in) and the price impact before the user signs.
- Approve the exact amount, not an unlimited allowance.

## MCP tools to call first

Read-only:

1. `pepu_pepuswap_quote` with `tokenIn`, `tokenOut` and `amount` (`PEPU` for native): best route, alternatives and price impact.
2. `pepu_pepuswap_pool_info` with `tokenA` and `tokenB`: each existing fee-tier pool with its liquidity, tick and price, and a warning on very low-liquidity pools.
3. `pepu_pepuswap_positions` with `owner`: the liquidity positions the address holds, with uncollected fees (paged: `limit`, `offset`).

Prepare only (returns `{ to, data, value }`, never sends):

4. `pepu_prepare_pepuswap_swap` with `tokenIn`, `tokenOut`, `amount`, `mode`, `recipient`, `slippageBps`. For ERC-20 input it also returns the exact-amount `approve` to send first.

## Steps

1. **Quote.** Call `pepu_pepuswap_quote`. Show the user the route, the expected output and the price impact. Treat a pool flagged as low-liquidity as unsafe for anything but a small trade.
2. **Prepare.** Call `pepu_prepare_pepuswap_swap`. Show the minimum out (exact-in) or maximum in (exact-out) and the deadline.
3. **Approve if needed.** For an ERC-20 input send the returned `approve` for the exact amount first. Native PEPU in needs no approval.
4. **Sign.** The user's wallet (or a session key within its policy) signs and sends the `{ to, data, value }`.
5. **Liquidity.** In code use `readPositions`, `buildMint`, `buildIncreaseLiquidity`, `buildDecreaseLiquidity` and `buildCollect`; pick ticks with `nearestUsableTick` and `getSqrtRatioAtTick`.
6. **No popup per trade.** Build the scope with `buildPepuswapSessionCalls`, pass it to `buildKernelSessionPolicies` with an expiry of 24 hours at most, and follow `pepu-sponsored-session`.

## Verify

- `pepuswapMatchesRegistry()` is true, and the prepared call targets SwapRouter02 (`multicall`).
- The route passes through WPEPU for native PEPU and the minimum out matches the slippage you set.
- `pepu_explain_tx` on the transaction hash after the user sends it, and `pepu_decode_tx_logs` to see the pool `Swap` events.

## Pitfalls

- Pools hold WPEPU, not native PEPU: pass WPEPU to the quoter and let the router wrap and unwrap.
- A `minOut` of 0 removes slippage protection; always derive it from the quote.
- A thin pool can show a good spot price and a large price impact: read the impact, not only the output.
- SwapRouter02 has no Permit2: approve the exact amount, not an unlimited allowance.
- The L2 gas estimate excludes the Nitro L1 data cost.
- Do not hand an agent a private key. It prepares; the user signs.

## Never hand-roll

Use `quoteBestRoute`, `buildSwap`, `buildApprove`, `applySlippageDown`, `applySlippageUp`, `readPositions` and `buildPepuswapSessionCalls`. Do not hand-encode the router multicall or the path bytes, do not compute ticks or sqrt prices by hand, and do not hard-code addresses: use `pepuswapAddresses`.
