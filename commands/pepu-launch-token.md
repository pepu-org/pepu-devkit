---
description: Launch a token on Pumppad, or buy, sell and claim creator fees, by preparing unsigned transactions for the user to sign. Nothing is sent by the agent.
argument-hint: "<launch, buy, sell, claim or progress> <token name, symbol or address>"
allowed-tools: Read, Write, Edit, Glob, Grep, mcp__plugin_pepu-devkit_pepu__pepu_pumppad_list_launches, mcp__plugin_pepu-devkit_pepu__pepu_pumppad_token_info, mcp__plugin_pepu-devkit_pepu__pepu_pumppad_curve_progress, mcp__plugin_pepu-devkit_pepu__pepu_pumppad_creator_fees, mcp__plugin_pepu-devkit_pepu__pepu_prepare_pumppad_launch, mcp__plugin_pepu-devkit_pepu__pepu_prepare_pumppad_buy, mcp__plugin_pepu-devkit_pepu__pepu_prepare_pumppad_sell, mcp__plugin_pepu-devkit_pepu__pepu_prepare_creator_fee_claim
---

Work with Pumppad tokens. Request: $ARGUMENTS

Follow the `pepu-pumppad` skill. You prepare transactions; you never sign or send, and you never ask for a private key.

1. Check readiness with `pepu_pumppad_list_launches` or `pepu_pumppad_token_info`. If a tool answers `ready: false`, report the missing contracts and the environment variables that supply them, and stop. Do not invent addresses.
2. For a launch, collect name, symbol and a `metadataURI` (the growth service `POST /metadata` returns one), then call `pepu_prepare_pumppad_launch`. Pass `agent: { name: "claude-code" }` so the launch is labelled as an AI-agent launch. Show the user the name, symbol, launch fee, initial buy and total value before they sign.
3. For a buy or sell, call `pepu_prepare_pumppad_buy` or `pepu_prepare_pumppad_sell` and show the quote and the minimum out. For progress, call `pepu_pumppad_curve_progress` (it also returns the transaction that completes a deferred bond). For earnings, call `pepu_pumppad_creator_fees`, then `pepu_prepare_creator_fee_claim`.
4. Return the unsigned `{ to, data, value }` and tell the user to review it and sign it in their own wallet. Say that tokens can lose all value and that this is not investment advice.
5. For an app that trades with no popup, point to `pepu-pumppad` (`buildPumppadSessionCalls`) and `/pepu-add-session`.
