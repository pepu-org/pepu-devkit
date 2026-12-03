import { isAddress } from "viem";
import type { Address } from "viem";

/**
 * Shared plumbing for the address books of the `pepuswap` and `pumppad`
 * modules: explicit `undefined` until a contract is deployed, an override
 * and environment hook, and a typed "not deployed yet" error.
 */

/** Thrown when a helper needs a contract that has no address on this chain yet. */
export class PepuNotDeployedError extends Error {
  readonly code = "NOT_DEPLOYED" as const;
  /** Registry keys that have no address. */
  readonly missing: readonly string[];
  /** Environment variables that would supply them. */
  readonly envVars: readonly string[];

  constructor(what: string, missing: readonly string[], envVars: readonly string[]) {
    super(
      `${what} is not deployed on this chain yet (no address for: ${missing.join(", ")}). ` +
        `Pass the address as an override, or set ${envVars.join(", ")}.`,
    );
    this.name = "PepuNotDeployedError";
    this.missing = missing;
    this.envVars = envVars;
  }
}

/** `clPoolManager` to `CL_POOL_MANAGER`. */
export function toEnvSuffix(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase();
}

function defaultEnv(): Record<string, string | undefined> {
  return typeof process !== "undefined" && process.env ? process.env : {};
}

export interface ResolveBookOptions<N extends string> {
  /** Explicit addresses; they win over the registry and the environment. */
  overrides?: Partial<Record<N, Address | undefined>>;
  /** Environment to read (default `process.env` when it exists). */
  env?: Record<string, string | undefined>;
}

/**
 * Registry value, replaced by the environment (`<PREFIX>_<NAME>`), replaced by
 * an explicit override. Malformed env values are ignored (they never reach a
 * calldata builder); malformed overrides throw.
 */
export function resolveBook<N extends string>(
  base: Readonly<Record<N, Address | undefined>>,
  prefix: string,
  opts: ResolveBookOptions<N> = {},
): Record<N, Address | undefined> {
  const env = opts.env ?? defaultEnv();
  const out = { ...base } as Record<N, Address | undefined>;
  for (const name of Object.keys(base) as N[]) {
    const fromEnv = env[`${prefix}_${toEnvSuffix(name)}`];
    if (fromEnv !== undefined && fromEnv !== "" && isAddress(fromEnv, { strict: false })) {
      out[name] = fromEnv as Address;
    }
    const override = opts.overrides?.[name];
    if (override !== undefined) {
      if (!isAddress(override, { strict: false })) {
        throw new TypeError(`Override for "${name}" is not a valid address: ${String(override)}`);
      }
      out[name] = override;
    }
  }
  return out;
}

/** Returns the addresses for `names`, or throws {@link PepuNotDeployedError} listing every missing one. */
export function requireNames<N extends string, K extends N>(
  what: string,
  prefix: string,
  book: Readonly<Record<N, Address | undefined>>,
  names: readonly K[],
): Record<K, Address> {
  const missing = names.filter((n) => book[n] === undefined);
  if (missing.length > 0) {
    throw new PepuNotDeployedError(
      what,
      missing,
      missing.map((n) => `${prefix}_${toEnvSuffix(n)}`),
    );
  }
  return Object.fromEntries(names.map((n) => [n, book[n] as Address])) as Record<K, Address>;
}
