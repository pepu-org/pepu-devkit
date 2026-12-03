import type { Address, Hex } from "viem";

import type { WireVoucher } from "./voucher.js";

/**
 * Typed clients for the two read/write HTTP services around Pumppad. Neither
 * client sends a transaction or holds a key; both take a configurable base URL
 * (the services have no public default yet) and an injectable `fetch`.
 */

export type FetchLike = (input: string, init?: { method?: string; headers?: Record<string, string>; body?: string | FormData }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
}>;

/** Environment variables the clients read through `resolveServiceUrls`. */
export const PUMPPAD_SERVICE_ENV = { indexerUrl: "PEPU_INDEXER_URL", growthUrl: "PEPU_GROWTH_URL" } as const;

/** Reads `PEPU_INDEXER_URL` and `PEPU_GROWTH_URL` (or the given env). Missing means "not configured". */
export function resolveServiceUrls(env?: Record<string, string | undefined>): { indexerUrl: string | null; growthUrl: string | null } {
  const e = env ?? (typeof process !== "undefined" && process.env ? process.env : {});
  const clean = (v: string | undefined): string | null => (v && /^https?:\/\//.test(v) ? v.replace(/\/+$/, "") : null);
  return { indexerUrl: clean(e[PUMPPAD_SERVICE_ENV.indexerUrl]), growthUrl: clean(e[PUMPPAD_SERVICE_ENV.growthUrl]) };
}

/** Thrown for a non-2xx answer. `body` is the (truncated) response text. */
export class PepuServiceError extends Error {
  readonly status: number;
  readonly body: string;
  constructor(service: string, path: string, status: number, body: string) {
    super(`${service} ${path} answered ${status}: ${body.slice(0, 200)}`);
    this.name = "PepuServiceError";
    this.status = status;
    this.body = body.slice(0, 500);
  }
}

interface BaseOptions {
  /** Service base URL, for example `https://indexer.example.com`. */
  baseUrl: string;
  fetch?: FetchLike;
}

function normalizeBase(url: string): string {
  if (!/^https?:\/\//.test(url)) throw new TypeError("baseUrl must start with http:// or https://");
  return url.replace(/\/+$/, "");
}

function qs(params: Record<string, string | number | undefined>): string {
  const q = Object.entries(params)
    .filter((e): e is [string, string | number] => e[1] !== undefined)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join("&");
  return q ? `?${q}` : "";
}

// ------------------------------------------------------------------ indexer

export type LaunchFilter = "new" | "trending" | "about-to-bond" | "bonded";

/** Where a token is in its life (see `PumppadStage`). */
export type LaunchStage = "curve" | "bond-pending" | "bonded";

/** One launch as the indexer returns it (`GET /launches`, `/launches/:token`). Numbers are display values, not wei. */
export interface IndexerLaunch {
  token: Address;
  /** The V3 pool the token bonds into (known from launch; trades there only after bonding). */
  pool: Address | null;
  name: string;
  symbol: string;
  logoUrl: string | null;
  description: string | null;
  metadataURI: string;
  creator: Address;
  launchedAt: number;
  /** The base trading fee in bps (the live fee is higher during the anti-snipe window). */
  feeBps: number;
  /** Bonding target in PEPU (display units). */
  targetPepu: number;
  /** Net PEPU in the curve (display units; the full target once bonded). */
  netPepu: number;
  /** 0 to 1. */
  progress: number;
  stage: LaunchStage;
  bonded: boolean;
  bondedAt: number | null;
  /** True while the curve is full but the bond failed softly: anyone can complete it (`alignStep` / `bond`). */
  bondDeferred: boolean;
  /** The locked V3 position NFT id, once bonded. */
  positionId: string | null;
  tradeCount: number;
  volumeNative: number | null;
  volumeUsd: number | null;
  priceNative: number | null;
  priceUsd: number | null;
  priceChange24h: number | null;
  marketCapNative: number | null;
  marketCapUsd: number | null;
  creatorFeesAccruedPepu: number;
  creatorFeesClaimedPepu: number;
  [extra: string]: unknown;
}

export interface IndexerLaunchList {
  items: IndexerLaunch[];
  total?: number;
  limit: number;
  offset: number;
}

export interface IndexerCreatorStats {
  creator: Address;
  launches: number;
  bonded: number;
  volumeNative: number;
  volumeUsd: number | null;
  feesAccruedPepu: number;
  feesClaimedPepu: number;
  feesUnclaimedPepu: number;
  tokens: IndexerLaunch[];
}

export interface IndexerClient {
  health(): Promise<unknown>;
  listLaunches(q?: { filter?: LaunchFilter; creator?: Address; limit?: number; offset?: number; q?: string }): Promise<IndexerLaunchList>;
  getLaunch(token: Address): Promise<IndexerLaunch | { token: Address; indexed: false }>;
  launchTrades(token: Address, q?: { limit?: number; before?: string }): Promise<{ items: Record<string, unknown>[]; next: string | null }>;
  launchCandles(token: Address, q?: { interval?: string; currency?: "native" | "usd"; limit?: number }): Promise<{ candles: Record<string, unknown>[] }>;
  getCreator(address: Address): Promise<IndexerCreatorStats>;
  getToken(address: Address): Promise<Record<string, unknown>>;
  getPool(id: Hex | Address): Promise<Record<string, unknown>>;
  leaderboard(kind: "volume" | "creators"): Promise<{ items: Record<string, unknown>[] }>;
  overview(): Promise<Record<string, unknown>>;
}

/**
 * Client for the PepuSwap + Pumppad indexer (`GET /launches`, `/launches/:token` and its `/trades` and
 * `/candles`, `/creators/:address`, `/leaderboards/:kind`, `/tokens/:address`, `/pools/:id`, `/stats/overview`). Read-only.
 *
 * @example
 * const indexer = createIndexerClient({ baseUrl: process.env.PEPU_INDEXER_URL! });
 * const { items } = await indexer.listLaunches({ filter: "trending", limit: 10 });
 */
export function createIndexerClient(o: BaseOptions): IndexerClient {
  const base = normalizeBase(o.baseUrl);
  const f = (o.fetch ?? (globalThis.fetch as unknown as FetchLike));
  const get = async <T>(path: string): Promise<T> => {
    const res = await f(`${base}${path}`, { headers: { accept: "application/json" } });
    if (!res.ok) throw new PepuServiceError("indexer", path, res.status, await res.text());
    return (await res.json()) as T;
  };
  return {
    health: () => get("/health"),
    listLaunches: (q = {}) => get(`/launches${qs({ filter: q.filter, creator: q.creator, limit: q.limit, offset: q.offset, q: q.q })}`),
    getLaunch: (token) => get(`/launches/${token.toLowerCase()}`),
    launchTrades: (token, q = {}) => get(`/launches/${token.toLowerCase()}/trades${qs({ limit: q.limit, before: q.before })}`),
    launchCandles: (token, q = {}) => get(`/launches/${token.toLowerCase()}/candles${qs({ interval: q.interval, currency: q.currency, limit: q.limit })}`),
    getCreator: (address) => get(`/creators/${address.toLowerCase()}`),
    getToken: (address) => get(`/tokens/${address.toLowerCase()}`),
    getPool: (id) => get(`/pools/${id}`),
    leaderboard: (kind) => get(`/leaderboards/${kind}`),
    overview: () => get("/stats/overview"),
  };
}

// ------------------------------------------------------------------ growth

export interface GrowthTokenDraft {
  name: string;
  symbol: string;
  image?: string;
}

export interface GrowthShareIntent {
  code: string;
  tweetText: string;
  intentUrl: string;
  [extra: string]: unknown;
}

export interface GrowthVoucherResponse {
  voucher: WireVoucher;
  /** 65-byte `r || s || v`. */
  signature: Hex;
  domain: { name: string; version: string; chainId: number; verifyingContract: Address };
}

export interface GrowthMetadataResult {
  id: string;
  /** Pass this as `Pumppad.launch`'s `metadataURI`. */
  metadataURI: string;
  imageUrl: string;
}

export interface GrowthClientOptions extends BaseOptions {
  /** Privy access token for the authenticated routes (`/share/*`, `/ref/me*`). */
  getAuthToken?: () => string | Promise<string>;
  /** Agent attribution, `name/version`: sent as `x-pepu-agent` on every request. */
  agent?: string;
}

export interface GrowthClient {
  health(): Promise<{ ok?: boolean; signer?: Address; [extra: string]: unknown }>;
  shareIntent(body: { creator: Address; tokenDraft: GrowthTokenDraft; agent?: string; ref?: string }): Promise<GrowthShareIntent>;
  shareVerify(body: { tweetUrl: string }): Promise<GrowthVoucherResponse>;
  getVoucher(code: string): Promise<GrowthVoucherResponse>;
  resolveReferral(code: string): Promise<{ code: string; referrer: Address }>;
  myReferral(): Promise<{ code: string; [extra: string]: unknown }>;
  attributeReferral(code: string): Promise<unknown>;
  leaderboardCurrent(): Promise<Record<string, unknown>>;
  leaderboardEpochs(): Promise<{ epochs: unknown[] }>;
  /** Uploads token metadata (image up to 1 MB plus name, symbol and optional links). Rate limited to 10 per hour per IP. */
  uploadMetadata(form: FormData): Promise<GrowthMetadataResult>;
}

/**
 * Client for the growth service ("Share to Launch"): sponsor vouchers,
 * referral codes (the `referrer` goes to the router), the Most Viral
 * leaderboard and token metadata upload. It never sends a transaction.
 * Authenticated routes need a Privy access token through `getAuthToken`.
 */
export function createGrowthClient(o: GrowthClientOptions): GrowthClient {
  const base = normalizeBase(o.baseUrl);
  const f = (o.fetch ?? (globalThis.fetch as unknown as FetchLike));
  const call = async <T>(method: "GET" | "POST", path: string, body?: unknown, auth = false): Promise<T> => {
    const headers: Record<string, string> = { accept: "application/json" };
    if (o.agent) headers["x-pepu-agent"] = o.agent;
    if (auth) {
      if (!o.getAuthToken) throw new Error(`${path} needs a Privy access token: pass getAuthToken.`);
      headers.authorization = `Bearer ${await o.getAuthToken()}`;
    }
    let payload: string | FormData | undefined;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const init: { method: string; headers: Record<string, string>; body?: string | FormData } = { method, headers };
    if (payload !== undefined) init.body = payload;
    const res = await f(`${base}${path}`, init);
    if (!res.ok) throw new PepuServiceError("growth", path, res.status, await res.text());
    return (await res.json()) as T;
  };
  return {
    health: () => call("GET", "/health"),
    shareIntent: (b) => call("POST", "/share/intent", b, true),
    shareVerify: (b) => call("POST", "/share/verify", b, true),
    getVoucher: (code) => call("GET", `/share/voucher/${encodeURIComponent(code)}`, undefined, true),
    resolveReferral: (code) => call("GET", `/ref/${encodeURIComponent(code)}`),
    myReferral: () => call("POST", "/ref/me", {}, true),
    attributeReferral: (code) => call("POST", "/ref/attribute", { code }, true),
    leaderboardCurrent: () => call("GET", "/leaderboard/current"),
    leaderboardEpochs: () => call("GET", "/leaderboard/epochs"),
    uploadMetadata: (form) => call("POST", "/metadata", form),
  };
}
