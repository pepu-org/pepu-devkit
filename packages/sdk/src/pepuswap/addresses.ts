import type { Address } from "viem";

import { pepuMainnet } from "../chains.js";
import { isDeployed } from "../contracts.js";
import { pepuSwapContracts } from "../dex.js";

/** The PepuSwap (Uniswap V3) deployment on Pepe Unchained V2, chain 97741. */
export interface PepuswapAddresses {
  factory: Address;
  swapRouter02: Address;
  quoterV2: Address;
  positionManager: Address;
  tickLens: Address;
  v3Staker: Address;
  /** PepuSwap's own Multicall2-style contract (not Multicall3). */
  multicall2: Address;
  /** Multicall3 at the PEPU-specific address. */
  multicall3: Address;
  wpepu: Address;
  usdc: Address;
  usdt: Address;
}

/** Mainnet address book. Every entry is byte-identical to canonical Uniswap V3 (or WETH9 / Multicall). */
export const pepuswapAddresses: PepuswapAddresses = {
  factory: "0x5984B8BF2d4dB9C0aCB1d7924762e4474D80C807",
  swapRouter02: "0x150c3F0f16C3D9EB34351d7af9c961FeDc97A0fb",
  quoterV2: "0xd647b2D80b48e93613Aa6982b85f8909578b4829",
  positionManager: "0xe2060CbdE18b5e765c86e5Cd6EE68AF209a9faa7",
  tickLens: "0x4EB8aA84c066f9bf210eAfE33B30AE49BfafD9a6",
  v3Staker: "0x0a875d1C72cb4e1CD61401c3C49f85Df45071f83",
  multicall2: "0x927af2a6B76d2d8206d93004463F8C122701383B",
  multicall3: "0x9CE19273Ae9c24437DFF512E8DFCAed4E4B001bd",
  wpepu: "0xF9Cf4A16d26979b929Be7176bAc4e7084975FCB8",
  usdc: "0x20fB684Bfc1aBAaD3AceC5712f2Aa30bd494dF74",
  usdt: "0x06f69A40C33C5A4Cd038BBE1DA689D4D636Ec448",
};

/** Fee tiers the factory enables, in hundredths of a bip (500 = 0.05%). */
export const PEPUSWAP_FEE_TIERS = [100, 500, 3000, 10000] as const;
export type PepuswapFeeTier = (typeof PEPUSWAP_FEE_TIERS)[number];

/** Tick spacing per fee tier (Uniswap V3 defaults). */
export const PEPUSWAP_TICK_SPACING: Readonly<Record<PepuswapFeeTier, number>> = {
  100: 1,
  500: 10,
  3000: 60,
  10000: 200,
};

/** Tokens used as hop connectors when routing: WPEPU, USDC, USDT. */
export function pepuswapConnectors(a: PepuswapAddresses = pepuswapAddresses): Address[] {
  return [a.wpepu, a.usdc, a.usdt];
}

/** Address book for a chain id. Throws for anything but mainnet (there is no testnet deployment). */
export function getPepuswapAddresses(chainId: number = pepuMainnet.id): PepuswapAddresses {
  if (chainId !== pepuMainnet.id) {
    throw new RangeError(`PepuSwap is deployed on Pepe Unchained V2 mainnet (${pepuMainnet.id}) only, not chain ${chainId}.`);
  }
  return pepuswapAddresses;
}

/** True when the SDK registry (`dex.ts`) agrees with this address book. Guards against drift. */
export function pepuswapMatchesRegistry(): boolean {
  const reg = pepuSwapContracts[pepuMainnet.id];
  if (!reg) return false;
  const pairs: [keyof typeof reg, Address][] = [
    ["v3Factory", pepuswapAddresses.factory],
    ["swapRouter02", pepuswapAddresses.swapRouter02],
    ["quoterV2", pepuswapAddresses.quoterV2],
    ["positionManager", pepuswapAddresses.positionManager],
    ["tickLens", pepuswapAddresses.tickLens],
    ["v3Staker", pepuswapAddresses.v3Staker],
    ["multicallNonCanonical", pepuswapAddresses.multicall2],
  ];
  return pairs.every(([k, addr]) => {
    const e = reg[k];
    return isDeployed(e) && e.address.toLowerCase() === addr.toLowerCase();
  });
}
