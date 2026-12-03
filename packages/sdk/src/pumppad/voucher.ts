import { hashTypedData } from "viem";
import type { Address, Hex } from "viem";

import type { PumppadVoucher } from "./calls.js";

/**
 * EIP-712 typed data of a SponsorPool voucher. Identical to `SponsorPool` / `lib/Voucher.sol` in Pumppad v3:
 *
 *   domain  = { name: "PumppadSponsor", version: "1", chainId, verifyingContract: <SponsorPool> }
 *   Voucher = Voucher(address creator,uint256 nonce,uint256 expiry,uint256 campaignId,uint256 maxLaunchFee)
 *
 * The signature the contract accepts is the 65-byte `r || s || v` form. Signing is a BACKEND job (the growth service
 * holds the signer key); this SDK only builds the typed data so a client can display or verify a voucher.
 */
export const VOUCHER_TYPES = {
  Voucher: [
    { name: "creator", type: "address" },
    { name: "nonce", type: "uint256" },
    { name: "expiry", type: "uint256" },
    { name: "campaignId", type: "uint256" },
    { name: "maxLaunchFee", type: "uint256" },
  ],
} as const;

export const VOUCHER_DOMAIN_NAME = "PumppadSponsor" as const;
export const VOUCHER_DOMAIN_VERSION = "1" as const;

export interface VoucherDomainInput {
  /** 97741 on Pepe Unchained V2. */
  chainId: number;
  /** The SponsorPool. */
  verifyingContract: Address;
}

/** `{ domain, types, primaryType, message }` for `signTypedData` / `hashTypedData`. */
export function voucherTypedData(voucher: PumppadVoucher, domain: VoucherDomainInput) {
  return {
    domain: {
      name: VOUCHER_DOMAIN_NAME,
      version: VOUCHER_DOMAIN_VERSION,
      chainId: domain.chainId,
      verifyingContract: domain.verifyingContract,
    },
    types: VOUCHER_TYPES,
    primaryType: "Voucher",
    message: voucher,
  } as const;
}

/** EIP-712 digest; equals `SponsorPool.digest(voucher)` on chain. */
export function voucherDigest(voucher: PumppadVoucher, domain: VoucherDomainInput): Hex {
  return hashTypedData(voucherTypedData(voucher, domain));
}

/** A voucher as the growth service returns it (JSON, big numbers as decimal strings). */
export interface WireVoucher {
  creator: Address;
  nonce: string | number | bigint;
  expiry: string | number | bigint;
  campaignId: string | number | bigint;
  maxLaunchFee: string | number | bigint;
}

/** Converts a JSON voucher to the bigint form the call builders take. */
export function parseVoucher(v: WireVoucher): PumppadVoucher {
  return {
    creator: v.creator,
    nonce: BigInt(v.nonce),
    expiry: BigInt(v.expiry),
    campaignId: BigInt(v.campaignId),
    maxLaunchFee: BigInt(v.maxLaunchFee),
  };
}

/** True when the voucher has expired at `nowSeconds` (default now). `expiry` is inclusive. */
export function isVoucherExpired(v: Pick<PumppadVoucher, "expiry">, nowSeconds: number = Math.floor(Date.now() / 1000)): boolean {
  return BigInt(nowSeconds) > v.expiry;
}
