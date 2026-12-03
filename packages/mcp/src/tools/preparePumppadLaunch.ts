/**
 * pepu_prepare_pumppad_launch
 *
 * WHAT: Builds the UNSIGNED transaction that launches a Pumppad token with
 * `buildLaunchCall` (pays the launch fee read live from LaunchConfig, plus an optional
 * initial buy) or, when a sponsor voucher is supplied, `buildSponsoredLaunchCall`
 * (the SponsorPool pays the fee). Optionally attaches agent attribution
 * (`buildAgentAttribution`) for "AI-agent launches": an off-chain label the
 * growth service records, nothing on chain. It NEVER signs or sends and holds
 * no key: the creator's wallet signs.
 *
 * Returns `ready: false` while Pumppad is not deployed.
 */

import { z } from "zod";
import { formatUnits, parseEther, type Address, type Hex } from "viem";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  PUMPPAD_LIMITS,
  PUMPPAD_TOTAL_SUPPLY,
  deriveCurve,
  quoteCurveBuy,
  readLaunchFee,
  readLaunchConfig,
  buildAgentAttribution,
  buildLaunchCall,
  buildSponsoredLaunchCall,
  parseVoucher,
  pumppadAbi,
  randomLaunchSalt,
  requirePumppadAddresses,
  resolvePumppadAddresses,
  validateLaunchParams,
  type PumppadLaunchParams,
} from "@pepu-chain/sdk/pumppad";
import { annotate } from "../annotations.js";
import { actionableError } from "../errors.js";
import { jsonResult } from "../format.js";
import { guardedHandler } from "../rpc-guard.js";
import { getPublicClient } from "../rpc.js";
import { CHAIN_ID, PUMPPAD_RISK_NOTE, UNSIGNED_NOTE, gracefully, presentCall, toAddress, toRecipient } from "../pumppad-common.js";

const inputSchema = {
  name: z.string().min(1).describe(`Token name, 1 to ${PUMPPAD_LIMITS.nameBytes} bytes. The metadata service trims to 32 characters.`),
  symbol: z.string().min(1).describe(`Token symbol, 1 to ${PUMPPAD_LIMITS.symbolBytes} bytes (the metadata service accepts 12 letters, digits, $, _ and -).`),
  metadataURI: z.string().describe(`URL of the token metadata JSON (image, description, links), at most ${PUMPPAD_LIMITS.metadataUriBytes} bytes. Create it with the growth service POST /metadata, which returns this URL.`),
  initialBuyPepu: z.string().default("0").describe("PEPU to spend on an initial buy in the same transaction, as a decimal string (default '0'). Added to the launch fee. Capped on chain at LaunchConfig.maxInitialBuyBps of supply (read live), at the base fee."),
  creator: z.string().optional().describe("The creator wallet that will sign (used to predict the token address and to check a voucher). Optional."),
  salt: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional().describe("A 32-byte hex salt for the CREATE2 token address. Random when omitted."),
  launchFeePepu: z.string().optional().describe("Override the launch fee in PEPU. By default it is read live from LaunchConfig.launchFee() on chain."),
  voucher: z
    .object({
      creator: z.string(),
      nonce: z.union([z.string(), z.number()]),
      expiry: z.union([z.string(), z.number()]),
      campaignId: z.union([z.string(), z.number()]),
      maxLaunchFee: z.union([z.string(), z.number()]),
    })
    .optional()
    .describe("A sponsor voucher from the growth service (POST /share/verify). With it the SponsorPool pays the launch fee; only the initial buy is sent as value."),
  signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/).optional().describe("The 65-byte voucher signature (r || s || v). Required with voucher."),
  agent: z
    .object({ name: z.string(), version: z.string().optional() })
    .optional()
    .describe("Mark this as an AI-agent launch: name and optional version of the calling agent. Off-chain attribution only (growth service header x-pepu-agent and a 'Launched by' metadata attribute)."),
};

export function registerPreparePumppadLaunchTool(server: McpServer): void {
  server.registerTool(
    "pepu_prepare_pumppad_launch",
    {
      title: "Prepare a Pumppad token launch",
      description:
        "Prepare (never send) the transaction that launches a token on Pumppad: buildLaunchCall from @pepu-chain/sdk/pumppad encodes Pumppad.launch and sets value to the launch fee (read live from LaunchConfig.launchFee()) plus an optional initial buy. With a sponsor voucher and signature it uses buildSponsoredLaunchCall instead (the SponsorPool pays the fee; value is only the initial buy). An optional agent flag adds buildAgentAttribution output for AI-agent launches (off-chain label only). The token trades on a bonding curve and bonds into a locked 1% Uniswap V3 pool when the curve fills. Returns the unsigned { to, data, value }, the predicted token address when the creator is known, and warnings. This server never signs or holds a key. Returns ready: false while Pumppad is not deployed.",
      inputSchema,
      annotations: annotate({ readOnly: true, idempotent: true, openWorld: true }),
    },
    guardedHandler(async (a) =>
      gracefully("Pumppad launch", async () => {
        const { pumppad } = requirePumppadAddresses(CHAIN_ID, ["pumppad"]);
        const book = resolvePumppadAddresses(CHAIN_ID);
        /** The LaunchConfig address: every fee, curve and cap value is read from it live, never defaulted. */
        const needConfig = (why: string): Address => {
          if (book.config === undefined) {
            return actionableError(`The LaunchConfig address is unknown, so ${why} cannot be read from the chain.`, "These are live on-chain settings; this tool does not guess them.", "Set PUMPPAD_CONFIG to the LaunchConfig address and call again.");
          }
          return book.config;
        };
        const initialBuyPepu = (() => {
          try {
            return parseEther(a.initialBuyPepu);
          } catch {
            return actionableError(`initialBuyPepu "${a.initialBuyPepu}" is not a valid PEPU amount.`, "", "Pass a decimal string such as '500'.");
          }
        })();
        const salt = (a.salt as Hex | undefined) ?? randomLaunchSalt();
        const params: PumppadLaunchParams = { name: a.name, symbol: a.symbol, metadataURI: a.metadataURI, salt };
        try {
          validateLaunchParams(params);
        } catch (e) {
          actionableError(e instanceof Error ? e.message : "Invalid launch parameters.", "Pumppad would reject them.", "Fix the field and call again.");
        }

        const warnings: string[] = [UNSIGNED_NOTE, PUMPPAD_RISK_NOTE];
        const client = getPublicClient("mainnet");

        // Pre-check the initial buy against the on-chain cap (LaunchConfig.maxInitialBuyBps of supply, at the base fee).
        if (initialBuyPepu > 0n) {
          const cfg = await readLaunchConfig(client, needConfig("the initial-buy cap and the curve"));
          const fees = cfg.fees;
          const curve = deriveCurve(cfg.targetPepu, cfg.curveTokens);
          const maxTokens = (PUMPPAD_TOTAL_SUPPLY * BigInt(fees.maxInitialBuyBps)) / 10_000n;
          const q = quoteCurveBuy(curve, { realPepu: 0n, tokensSold: 0n }, initialBuyPepu, fees.baseFeeBps);
          if (q.tokensOut > maxTokens) {
            // Largest value whose tokens fit under the cap, by bisection on the (monotonic) curve.
            let lo = 0n;
            let hi = initialBuyPepu;
            for (let i = 0; i < 80; i++) {
              const mid = (lo + hi) / 2n;
              if (quoteCurveBuy(curve, { realPepu: 0n, tokensSold: 0n }, mid, fees.baseFeeBps).tokensOut <= maxTokens) lo = mid;
              else hi = mid;
            }
            actionableError(
              `initialBuyPepu ${a.initialBuyPepu} would buy ${formatUnits(q.tokensOut, 18)} tokens, above the on-chain initial-buy cap of ${formatUnits(maxTokens, 18)} tokens (${fees.maxInitialBuyBps / 100}% of supply).`,
              "Pumppad rejects the launch with InitialBuyTooLarge.",
              `Use at most about ${formatUnits(lo, 18)} PEPU, or launch with no initial buy and buy after launch.`,
            );
          }
        }
        const creator: Address | undefined = a.creator === undefined ? undefined : toRecipient(a.creator, "creator");

        let call;
        let sponsored = false;
        let feeSource: string;
        if (a.voucher !== undefined) {
          if (a.signature === undefined) actionableError("A voucher needs its signature.", "launchSponsored verifies both.", "Pass signature (r || s || v, 65 bytes).");
          const v = parseVoucher({ ...a.voucher, creator: toAddress(a.voucher.creator, "voucher.creator") });
          if (creator !== undefined && creator.toLowerCase() !== v.creator.toLowerCase()) {
            actionableError("The voucher was issued to a different creator.", `voucher.creator is ${v.creator}, creator is ${creator}.`, "launchSponsored requires msg.sender to equal voucher.creator: sign with the voucher's wallet.");
          }
          if (BigInt(Math.floor(Date.now() / 1000)) > v.expiry) warnings.push("The voucher has expired; the transaction would revert. Request a new one.");
          if (book.sponsorPool !== undefined) {
            const [poolBalance, feeRequired] = await Promise.all([
              client.getBalance({ address: book.sponsorPool }),
              readLaunchFee(client, needConfig("the launch fee the SponsorPool must cover")),
            ]);
            if (poolBalance < feeRequired) {
              actionableError(
                `The SponsorPool holds ${formatUnits(poolBalance, 18)} PEPU, less than the ${formatUnits(feeRequired, 18)} PEPU launch fee.`,
                "launchSponsored would revert with InsufficientPoolBalance.",
                "Launch without a voucher (omit voucher and signature) and pay the launch fee, or retry once the pool is funded.",
              );
            }
          }
          call = buildSponsoredLaunchCall({ pumppad, params, voucher: v, signature: a.signature as Hex, initialBuyPepu });
          sponsored = true;
          feeSource = "sponsored: the SponsorPool pays and burns the launch fee";
          warnings.push("Sponsored launch: msg.sender must be the voucher's creator, and each voucher is single-use.");
        } else {
          let launchFee: bigint | undefined;
          if (a.launchFeePepu !== undefined) {
            try {
              launchFee = parseEther(a.launchFeePepu);
            } catch {
              actionableError(`launchFeePepu "${a.launchFeePepu}" is not a valid PEPU amount.`, "", "Pass a decimal string.");
            }
            feeSource = "argument";
          } else {
            launchFee = await readLaunchFee(client, needConfig("the launch fee"));
            feeSource = "LaunchConfig.launchFee()";
          }
          call = buildLaunchCall({ pumppad, launchFee: launchFee as bigint, params, initialBuyPepu });
        }

        let predictedToken: Address | null = null;
        if (creator !== undefined) {
          try {
            predictedToken = await client.readContract({ address: pumppad, abi: pumppadAbi, functionName: "predictToken", args: [creator, salt, a.name, a.symbol] });
          } catch {
            predictedToken = null;
          }
        }

        const attribution = a.agent === undefined ? null : buildAgentAttribution({ name: a.agent.name, ...(a.agent.version !== undefined ? { version: a.agent.version } : {}) });
        return jsonResult({
          prepared: true,
          action: sponsored ? "launchSponsored" : "launch",
          transaction: presentCall(call),
          launch: { name: a.name, symbol: a.symbol, metadataURI: a.metadataURI, salt, initialBuyPepu: formatUnits(initialBuyPepu, 18), launchFeeSource: feeSource },
          predictedToken,
          attribution:
            attribution === null
              ? null
              : {
                  agent: attribution.value,
                  header: attribution.header,
                  metadataAttribute: attribution.metadataAttribute,
                  note: "Off-chain only: send this header (or the agent field) to the growth service on /share/intent and /metadata so the launch is labelled 'Launched by'. Nothing about it goes on chain.",
                },
          warnings,
          sdkFunction: sponsored ? "buildSponsoredLaunchCall (@pepu-chain/sdk/pumppad)" : "buildLaunchCall (@pepu-chain/sdk/pumppad)",
        });
      })),
  );
}
