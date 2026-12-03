import type { Address } from "viem";

import { pepuMainnet, pepuTestnet } from "../chains.js";
import { requireNames, resolveBook } from "../internal/deployments.js";
import type { ResolveBookOptions } from "../internal/deployments.js";

/**
 * Pumppad v3 contracts tracked per chain. The keys match the `deployments/<tag>-97741.json` file the deploy script
 * writes (`pumppad`, `router`, `sponsorPool`, `locker`, `config`, `tokenFactory`, `burnSink`, `bonder`).
 */
export type PumppadName = "pumppad" | "router" | "sponsorPool" | "locker" | "config" | "tokenFactory" | "burnSink" | "bonder";

export type PumppadAddressBook = Readonly<Record<PumppadName, Address | undefined>>;

/** Environment variable prefix: `PUMPPAD_PUMPPAD`, `PUMPPAD_ROUTER`, `PUMPPAD_SPONSOR_POOL`, `PUMPPAD_LOCKER`, `PUMPPAD_CONFIG`, ... */
export const PUMPPAD_ENV_PREFIX = "PUMPPAD";

const NOT_DEPLOYED: PumppadAddressBook = {
  pumppad: undefined,
  router: undefined,
  sponsorPool: undefined,
  locker: undefined,
  config: undefined,
  tokenFactory: undefined,
  burnSink: undefined,
  bonder: undefined,
};

/**
 * Pumppad addresses per chain id. Mainnet: Pumppad v3.2, deployed 2026-12-04 (first block 10580465). Governed by the TimelockController
 * 0x4ee840bAe41B3c857D85D9014d94bb6c50C19434 (24h delay), whose only proposer and executor is the 2-of-3 Safe
 * 0x72Bc758793D7605aDA8460fCCef034E6f13cE919. Pumppad v3.1 is retired (new launches paused). Settings are live LaunchConfig values: read them.
 * Override at runtime with an option or the `PUMPPAD_*` environment variables.
 */
export const pumppadAddresses: Readonly<Record<number, PumppadAddressBook>> = {
  [pepuMainnet.id]: {
    pumppad: "0x0382a0C308062171Ba0577e2b14E0B1E7F05E2C1",
    router: "0x79922747546FAa425Ed52a2D0bA54a7b966cBB93",
    sponsorPool: "0x2313042BE10998E002372C2955E725819fEbeF19",
    locker: "0x027059FF31508c1ed3326767a19cb76a925610E9",
    config: "0xf88576A727fc5A0a13C8b965989F8d66E0c9573c",
    tokenFactory: "0x48388a537d7014D204cfC3079EA3ce2268eD224A",
    burnSink: "0x873312aB9919A73B704D121eBC21B5fD94d6aa11",
    bonder: "0x7C4aE62d200f5Abfd525ff405555e8a534Cb730c",
  },
  [pepuTestnet.id]: { ...NOT_DEPLOYED },
};

/** What a trade needs: the router. */
export const PUMPPAD_TRADE_NAMES = ["router"] as const satisfies readonly PumppadName[];
/** What a launch, a claim or a bond needs: the Pumppad itself. */
export const PUMPPAD_LAUNCH_NAMES = ["pumppad"] as const satisfies readonly PumppadName[];

export type ResolvePumppadOptions = ResolveBookOptions<PumppadName>;

/**
 * The address book for a chain with environment (`PUMPPAD_<NAME>`) and explicit overrides applied. Unknown chains get an
 * all-`undefined` book.
 *
 * @example
 * const a = resolvePumppadAddresses(97741, { overrides: { router: "0x..." } });
 */
export function resolvePumppadAddresses(chainId: number, opts: ResolvePumppadOptions = {}): PumppadAddressBook {
  return resolveBook(pumppadAddresses[chainId] ?? NOT_DEPLOYED, PUMPPAD_ENV_PREFIX, opts);
}

/** One address, or `undefined` while it is not deployed. */
export function getPumppadAddress(chainId: number, name: PumppadName, opts: ResolvePumppadOptions = {}): Address | undefined {
  return resolvePumppadAddresses(chainId, opts)[name];
}

/** The names that still have no address (empty when everything in `names` is deployed; default: pumppad and router). */
export function missingPumppadContracts(chainId: number, opts: ResolvePumppadOptions & { names?: readonly PumppadName[] } = {}): PumppadName[] {
  const book = resolvePumppadAddresses(chainId, opts);
  const names = opts.names ?? (["pumppad", "router"] as const);
  return [...names].filter((n) => book[n] === undefined);
}

/** True when every contract in `names` (default: pumppad and router) has an address. THE guard to call before building Pumppad calldata. */
export function isPumppadDeployed(chainId: number, opts: ResolvePumppadOptions & { names?: readonly PumppadName[] } = {}): boolean {
  return missingPumppadContracts(chainId, opts).length === 0;
}

/**
 * The addresses for `names`, or a `PepuNotDeployedError` listing every missing one and the environment variables that
 * would supply them.
 */
export function requirePumppadAddresses<K extends PumppadName>(chainId: number, names: readonly K[], opts: ResolvePumppadOptions = {}): Record<K, Address> {
  return requireNames("Pumppad", PUMPPAD_ENV_PREFIX, resolvePumppadAddresses(chainId, opts), names);
}
