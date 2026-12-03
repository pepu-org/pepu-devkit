---
description: Quote a PepuSwap swap (Uniswap V3, best route across fee tiers and two hops) and prepare the unsigned transaction. Nothing is sent by the agent.
argument-hint: "<amount> <tokenIn> to <tokenOut>"
allowed-tools: Read, Write, Edit, Glob, Grep, mcp__plugin_pepu-devkit_pepu__pepu_pepuswap_quote, mcp__plugin_pepu-devkit_pepu__pepu_pepuswap_pool_info, mcp__plugin_pepu-devkit_pepu__pepu_pepuswap_positions, mcp__plugin_pepu-devkit_pepu__pepu_prepare_pepuswap_swap
---

Swap on PepuSwap. Request: $ARGUMENTS

Follow the `pepu-pepuswap` skill. You prepare transactions; you never sign or send, and you never ask for a private key.

1. Call `pepu_pepuswap_quote` and report the route (tokens and fee tiers), the expected amount, the minimum out (or maximum in) and the price impact. `PEPU` means native PEPU.
2. For pool state call `pepu_pepuswap_pool_info`; for a wallet's liquidity positions call `pepu_pepuswap_positions`.
3. On the user's go-ahead call `pepu_prepare_pepuswap_swap` (it needs the `recipient`; ask for the user's address). Send the ERC-20 approval in `prerequisites` first when present.
4. Return the unsigned `{ to, data, value }` and tell the user to review it and sign it in their own wallet. Slippage and price impact are the user's risk.
