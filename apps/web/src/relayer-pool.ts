/**
 * Many relayers instead of one. The deployment names its relayers (`relayerUrl` first, then
 * `relayers`) and the user may add their own; every one is checked against this deployment at
 * `/relay/info` before use. Each action asks a few of them for a quote (a random subset weighted
 * by their record), checks each quote's network cost against this app's own gas reading, and
 * picks one of the good quotes at random. A relayer that is asked sees the request (operation, fee
 * asset, timing, IP address); one that isn't asked sees nothing of it. None can hold an action
 * hostage: one that does not broadcast in time is benched and the action is proved again for
 * another relayer (`withRelayFailover`).
 * Archive envelopes and backups still go to every configured relayer,
 * so every relayer sees those.
 *
 * Nothing here trusts a relayer: a relayer can refuse or delay, never spend. Peer lists that a
 * relayer supplies are used only for publishing public orders (intent-directory.ts).
 */
import { en } from "../../shared/i18n/core";
import measuredGas from "../../../config/measured-gas.json" with { type: "json" };
import type { Config } from "./types";
import { isMirrorHost, pageOrigin } from "./mirror-host";
import {
  advertisedMarkup,
  relayerOffers,
  relayerStatus,
} from "./relayer-availability";
import { savedRelayerUrl } from "./relayer-preferences";
import { isSoundRelayerKey } from "./relayer-key";

/** The most relayers the app uses at once, deployment and user together. */
export const MAX_RELAYERS = 10;
/** The most relayers a user may add. */
export const MAX_USER_RELAYERS = 6;
/** No broadcast after this long: prove the action again for another relayer. */
export const RELAY_STALL_MS = 60_000;
/** RFQ quotes are short-lived, so a relayer that sits on a pair is dropped sooner. */
export const RFQ_STALL_MS = 20_000;
/** A quote round waits this long for slow relayers: long enough for a relayer's 15-second quote
 * cooldown, which `request` waits out, to pass and the quote to arrive. */
export const QUOTE_TIMEOUT_MS = 25_000;
/** A quote within this share of the best score counts as good. */
export const GOOD_SCORE_MARGIN = 0.1;
/** Relayers asked per action. Fewer than all: each sees only some of the account's actions. */
export const QUOTE_SUBSET = 3;
/** A relayer that stalled an action sits out quote rounds this long, unless no other is left. */
export const STALL_COOLDOWN_MS = 30 * 60_000;
/** The network cost a quote may claim, against this app's own reading: the measured gas times
 * `GAS_SLACK` (real tokens, Aave and deeper trees cost more than the measurement; relayers charge
 * 15% more, `MEASURED_GAS_ALLOWANCE_BPS`, plus a claim share) at up to `PRICE_SLACK` times this
 * app's gas price (prices move between the two reads). */
export const GAS_SLACK = 1.5;
export const PRICE_SLACK = 2;
/** The gas price the ceiling never goes below. On a quiet chain the network's own price can be a
 * few wei (Sepolia: base fee 13 wei, tip 2 wei) while a relayer tips a fixed amount to be included
 * promptly (0.05 gwei); below a quarter gwei the ceiling still caps an action at well under a
 * dollar's worth of gas per measured million, so the check keeps its purpose without refusing
 * every honest quote. */
export const MIN_CEILING_GAS_PRICE_WEI = 250_000_000n;
/** Chains whose gas schedule the shipped measurements follow: they are taken on a local Anvil with
 * mainnet's schedule, so they hold for mainnet and for local or forked chains. */
const MEASURED_SCHEDULE_CHAINS: ReadonlySet<number> = new Set([1, 31337]);
/** On any other chain (Sepolia prices state creation several times higher, and its relayers quote
 * fixed budgets) the measurements say nothing about the gas, so only the protocol bounds it: twice
 * the EIP-7825 per-transaction cap, room for the relayer's fee-claim share and headroom. The price
 * check stays. */
export const OFF_SCHEDULE_GAS = 2 * 16_777_216;

const loopback = (url: URL) =>
  ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);

export interface RelayerEndpoint {
  /** The relayer's origin. */
  url: string;
  source: "deployment" | "user" | "peer";
  /** The deployment's pinned encryption key, for `relayerUrl` only. */
  pinnedKey?: string;
}

/** A relayer that answered `/relay/info` for this deployment. */
export interface RelayerInfo extends RelayerEndpoint {
  submissionKey: string;
  operations: string[];
  mode: string;
  transferEnvelopes: boolean;
  sponsorsCancellations: boolean;
  /** It keeps transfer envelopes for delivery (`transferDelivery: "archive"`). */
  archive: boolean;
  /** The intent adapter it lists orders for, when it says. */
  intentAdapter?: string;
  /** "hash-based" when it relays for a hash-based SealPool. */
  stack?: string;
  /** Optional directory of public order hubs. Used only by the intent client. */
  intentPeers?: string[];
  gasMarkup?: string;
}

/** Why a relayer is not used. */
export type RelayerProblem = "offline" | "mismatch" | "invalid";
export class RelayerCheckError extends Error {
  constructor(
    readonly url: string,
    readonly problem: RelayerProblem,
    message: string,
  ) {
    super(message);
    this.name = "RelayerCheckError";
  }
}

/** No relayer could take the action. */
export class NoRelayerError extends Error {
  constructor(
    message = en("No relayer is available for this action right now."),
  ) {
    super(message);
    this.name = "NoRelayerError";
  }
}

/** A relayer took the action but did not broadcast it in time. Its saved request is kept: it may
 * still land, and the account checkpoint the proof spends stops any second proof from landing too. */
export class RelayStalledError extends Error {
  constructor(
    readonly relayer: string,
    readonly quoteId: string,
    /** The account checkpoint nullifier the stalled proof spends. */
    readonly accountNullifier?: string,
  ) {
    super(
      en(
        "The relayer hasn’t sent your action after a minute. It’s saved and may still go through: check it under pending actions before trying again.",
      ),
    );
    this.name = "RelayStalledError";
  }
}

/** The stalled action's checkpoint is no longer the account's: something landed. Re-proving now
 * would make a second, separate action, so it stops instead. */
export class RaceDecidedError extends Error {
  constructor() {
    super(
      en(
        "Your earlier request reached the chain while it was being sent again. Refresh to see the result.",
      ),
    );
    this.name = "RaceDecidedError";
  }
}

// --- The list ---------------------------------------------------------------------------------

/** An origin the app may talk to for this deployment, or undefined. */
export function relayerOrigin(
  value: string,
  config: Pick<Config, "local">,
  page = pageOrigin(),
): string | undefined {
  try {
    const url = new URL(value.trim());
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !["", "/"].includes(url.pathname)
    )
      return undefined;
    if (config.local) return loopback(url) ? url.origin : undefined;
    const mirror = url.origin === page && isMirrorHost(url.hostname);
    return url.protocol === "https:" || mirror ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

/** One list per chain and pool, like the relayer preference. */
export const userRelayersKey = (config: Config) =>
  `seal:relayers:v1:${config.chainId}:${config.local ? config.deploymentId : config.pool.toLowerCase()}`;

/** Relayers the user added for this deployment, as saved in this browser. */
export function savedUserRelayers(config: Config): string[] {
  if (config.preview) return [];
  let values: unknown = [];
  try {
    values = JSON.parse(localStorage.getItem(userRelayersKey(config)) || "[]");
  } catch {
    /* A corrupt list is no list. */
  }
  const urls = Array.isArray(values)
    ? values
        .filter((value): value is string => typeof value === "string")
        .map((value) => relayerOrigin(value, config))
        .filter((value): value is string => Boolean(value))
    : [];
  return [...new Set(urls)].slice(0, MAX_USER_RELAYERS);
}

function writeUserRelayers(config: Config, urls: string[]) {
  try {
    if (urls.length)
      localStorage.setItem(userRelayersKey(config), JSON.stringify(urls));
    else localStorage.removeItem(userRelayersKey(config));
  } catch {
    throw new Error(
      "Could not save this setting. Allow browser storage and try again.",
    );
  }
  forgetRelayerHealth();
}

export function addUserRelayer(config: Config, value: string) {
  const url = relayerOrigin(value, config);
  if (!url) throw new Error("Use the relayer’s HTTPS address, with no path.");
  const saved = savedUserRelayers(config);
  if (relayerEndpoints(config).some((entry) => entry.url === url))
    throw new Error("This relayer is already in the list.");
  if (saved.length >= MAX_USER_RELAYERS)
    throw new Error(
      `You can add up to ${MAX_USER_RELAYERS} relayers. Remove one first.`,
    );
  writeUserRelayers(config, [...saved, url]);
  return url;
}

export function removeUserRelayer(config: Config, url: string) {
  writeUserRelayers(
    config,
    savedUserRelayers(config).filter((entry) => entry !== url),
  );
}

/** The deployment's relayers, `relayerUrl` first, then the user's; never more than `MAX_RELAYERS`. */
export function relayerEndpoints(config: Config): RelayerEndpoint[] {
  if (config.preview || config.relayerTransport !== "private-queue") return [];
  const entries: RelayerEndpoint[] = [];
  const seen = new Set<string>();
  const add = (
    value: string | undefined,
    entry: Omit<RelayerEndpoint, "url">,
  ) => {
    const url = value && relayerOrigin(value, config);
    if (!url || seen.has(url) || entries.length >= MAX_RELAYERS) return;
    seen.add(url);
    entries.push({ url, ...entry });
  };
  // A relayer the user chose to replace the default (Settings) is a deployment entry: the app
  // already talks to it as `relayerUrl`, with the key it discovered there.
  const custom = Boolean(savedRelayerUrl(config));
  add(config.relayerUrl, {
    source: custom ? "user" : "deployment",
    pinnedKey: config.relayerSubmissionKey,
  });
  for (const url of config.relayers ?? []) add(url, { source: "deployment" });
  for (const url of savedUserRelayers(config)) add(url, { source: "user" });
  return entries;
}

// --- Health -------------------------------------------------------------------------------

const HEALTHY_TTL_MS = 60_000;
const FAILED_TTL_MS = 15_000;
const health = new Map<
  string,
  { at: number; result: Promise<RelayerInfo | RelayerCheckError> }
>();
/** Drop cached `/relay/info` answers, e.g. after the list changed. */
export function forgetRelayerHealth() {
  health.clear();
}

/** Reads and checks one relayer's `/relay/info`: same chain, pool, transport and, for a pinned
 * relayer, the pinned key. */
export async function readRelayerInfo(
  config: Config,
  endpoint: RelayerEndpoint,
  {
    request = fetch,
    signal,
    timeoutMs = 5_000,
  }: { request?: typeof fetch; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<RelayerInfo> {
  let info: Record<string, unknown>;
  try {
    const response = await request(`${endpoint.url}/relay/info`, {
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs),
      cache: "no-store",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "error",
    });
    if (!response.ok)
      throw new RelayerCheckError(
        endpoint.url,
        "offline",
        en`The relayer answered ${response.status}.`,
      );
    info = await response.json();
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof RelayerCheckError) throw error;
    throw new RelayerCheckError(
      endpoint.url,
      "offline",
      en("The relayer did not answer."),
    );
  }
  const status = relayerStatus(info, {
    chainId: config.chainId,
    pool: config.pool,
    submissionKey:
      endpoint.pinnedKey ??
      (typeof info?.submissionKey === "string"
        ? info.submissionKey
        : undefined),
  });
  if (status === "Offline" || !(await isSoundRelayerKey(info.submissionKey)))
    throw new RelayerCheckError(
      endpoint.url,
      "invalid",
      en("This relayer does not serve this deployment."),
    );
  if (status === "Reload needed")
    throw new RelayerCheckError(
      endpoint.url,
      "mismatch",
      en("This relayer’s key changed. Reload the app."),
    );
  const offers = relayerOffers(info);
  return {
    ...endpoint,
    submissionKey: String(info.submissionKey),
    operations: info.operations as string[],
    mode: String(info.mode),
    ...offers,
    archive: info.transferDelivery === "archive",
    gasMarkup: advertisedMarkup(info.pricing),
    intentPeers:
      Array.isArray(info.intentPeers) &&
      info.intentPeers.length <= 8 &&
      info.intentPeers.every((peer) => typeof peer === "string")
        ? info.intentPeers
        : undefined,
    stack: typeof info.stack === "string" ? info.stack : undefined,
    intentAdapter:
      typeof info.intentAdapter === "string" &&
      /^0x[\da-f]{40}$/i.test(info.intentAdapter)
        ? info.intentAdapter
        : undefined,
  };
}

/** Every relayer's check, cached briefly so a quote round costs one `/relay/info` read at most. */
export async function checkRelayers(
  config: Config,
  {
    request = fetch,
    now = Date.now,
  }: { request?: typeof fetch; now?: () => number } = {},
): Promise<(RelayerInfo | RelayerCheckError)[]> {
  return Promise.all(
    relayerEndpoints(config).map((endpoint) => {
      const key = `${config.chainId}:${config.pool.toLowerCase()}:${endpoint.url}:${endpoint.pinnedKey ?? ""}`;
      const cached = health.get(key);
      if (cached && now() - cached.at < HEALTHY_TTL_MS) return cached.result;
      const result = readRelayerInfo(config, endpoint, { request }).catch(
        (error) =>
          error instanceof RelayerCheckError
            ? error
            : new RelayerCheckError(endpoint.url, "offline", String(error)),
      );
      health.set(key, { at: now(), result });
      void result.then((value) => {
        // Failures are retried sooner than successes.
        if (value instanceof RelayerCheckError)
          health.set(key, {
            at: now() - HEALTHY_TTL_MS + FAILED_TTL_MS,
            result,
          });
      });
      return result;
    }),
  );
}

/** Relayers that serve this deployment now, optionally only those offering `operation`. */
export async function healthyRelayers(
  config: Config,
  options: {
    operation?: string;
    exclude?: readonly string[];
    request?: typeof fetch;
    now?: () => number;
  } = {},
): Promise<RelayerInfo[]> {
  const checked = await checkRelayers(config, options);
  return checked.filter(
    (entry): entry is RelayerInfo =>
      !(entry instanceof RelayerCheckError) &&
      !options.exclude?.includes(entry.url) &&
      (!options.operation || entry.operations.includes(options.operation)),
  );
}

// --- Scores -------------------------------------------------------------------------------

/** What this browser saw of one relayer. Kept locally, never sent anywhere. */
export interface RelayerStats {
  /** Quotes asked and answered. */
  quotes: number;
  /** Quotes that failed, timed out or overstated their network cost. */
  failures: number;
  /** Moving average of the quote round trip. */
  latencyMs: number;
  /** Actions it broadcast, and the moving average of the time to do so. */
  broadcasts: number;
  broadcastMs: number;
  /** Actions it took and did not broadcast in time. */
  stalls: number;
  /** Requests it refused after quoting. */
  refusals: number;
  at: number;
  /** When it last stalled an action (ms). */
  stalledAt?: number;
}
const EMPTY_STATS: RelayerStats = {
  quotes: 0,
  failures: 0,
  latencyMs: 0,
  broadcasts: 0,
  broadcastMs: 0,
  stalls: 0,
  refusals: 0,
  at: 0,
};
/** Weight of the newest sample in a moving average. */
const EWMA = 0.3;
/** Scores older than this are forgotten: a relayer can recover. */
const STATS_TTL_MS = 14 * 24 * 3600_000;

export const relayerStatsKey = (config: Config) =>
  `seal:relayer-stats:v1:${config.chainId}:${config.local ? config.deploymentId : config.pool.toLowerCase()}`;

export function readRelayerStats(
  config: Config,
  now = Date.now(),
): Record<string, RelayerStats> {
  try {
    const value = JSON.parse(
      localStorage.getItem(relayerStatsKey(config)) || "{}",
    ) as Record<string, RelayerStats>;
    const result: Record<string, RelayerStats> = {};
    for (const [url, stats] of Object.entries(value ?? {}))
      if (
        stats &&
        typeof stats === "object" &&
        Number.isFinite(stats.at) &&
        now - stats.at < STATS_TTL_MS &&
        Object.keys(EMPTY_STATS).every((key) =>
          Number.isFinite(stats[key as keyof RelayerStats]),
        )
      )
        result[url] = stats;
    return result;
  } catch {
    return {};
  }
}

type StatsEvent =
  | { kind: "quote"; latencyMs: number }
  | { kind: "failure" }
  | { kind: "broadcast"; ms: number }
  | { kind: "stall" }
  | { kind: "refusal" };

/** Folds one observation into a relayer's stats (pure). */
export function nextStats(
  previous: RelayerStats | undefined,
  event: StatsEvent,
  now = Date.now(),
): RelayerStats {
  const s = { ...(previous ?? EMPTY_STATS), at: now };
  const average = (old: number, sample: number, count: number) =>
    count === 0 ? sample : old * (1 - EWMA) + sample * EWMA;
  switch (event.kind) {
    case "quote":
      s.latencyMs = average(s.latencyMs, event.latencyMs, s.quotes);
      s.quotes++;
      break;
    case "failure":
      s.failures++;
      break;
    case "broadcast":
      s.broadcastMs = average(s.broadcastMs, event.ms, s.broadcasts);
      s.broadcasts++;
      break;
    case "stall":
      s.stalls++;
      s.stalledAt = now;
      break;
    case "refusal":
      s.refusals++;
      break;
  }
  return s;
}

export function recordRelayer(
  config: Config,
  url: string,
  event: StatsEvent,
  now = Date.now(),
) {
  try {
    const all = readRelayerStats(config, now);
    all[url] = nextStats(all[url], event, now);
    localStorage.setItem(relayerStatsKey(config), JSON.stringify(all));
  } catch {
    /* Scores are a convenience: without storage every relayer starts even. */
  }
}

/**
 * Lower is better. The fee leads, relative to the round's reference fee (its median quote); a fee
 * below the reference scores as the reference, so undercutting the others buys nothing more than
 * a fair price and a cheap relayer can't win every round. Slow answers, slow broadcasts, stalls,
 * refusals and failed quotes add to it. A relayer with no history is scored on its fee and this
 * round's latency alone.
 */
export function relayerScore(
  fee: bigint,
  reference: bigint,
  stats: RelayerStats | undefined,
  latencyMs: number,
): number {
  const ratio =
    reference > 0n && fee > reference
      ? Number((fee * 1_000_000n) / reference) / 1_000_000
      : 1;
  const s = stats ?? EMPTY_STATS;
  const attempts = s.broadcasts + s.stalls + s.refusals;
  // Laplace-smoothed: one stall in a long good history matters less than one in two.
  const unreliable = (s.stalls + s.refusals) / (attempts + 2);
  const flaky = s.failures / (s.quotes + s.failures + 2);
  // A second of quote latency or ten seconds to broadcast weigh like a 5% higher fee.
  const slowQuote = Math.min(latencyMs, QUOTE_TIMEOUT_MS) / 20_000;
  const slowBroadcast =
    s.broadcasts > 0 ? Math.min(s.broadcastMs, RELAY_STALL_MS) / 200_000 : 0;
  return ratio * (1 + slowQuote + slowBroadcast + 2 * unreliable + flaky);
}

/** The round's reference fee: its median quote (the higher middle one for an even count). */
export function referenceFee(fees: readonly bigint[]): bigint {
  const sorted = [...fees].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return sorted[Math.floor(sorted.length / 2)] ?? 0n;
}

/** Whether a relayer stalled an action within the cooldown. */
export const benched = (stats: RelayerStats | undefined, now = Date.now()) =>
  stats?.stalledAt !== undefined && now - stats.stalledAt < STALL_COOLDOWN_MS;

/**
 * Up to `count` relayers to ask, at random, each weighted by its record (reliable, quick ones
 * more often); benched relayers only when too few others are left. Asking a few rather than all
 * keeps any one relayer from seeing every action this account takes.
 */
export function quoteSubset<T extends { url: string }>(
  relayers: readonly T[],
  stats: Record<string, RelayerStats>,
  count = QUOTE_SUBSET,
  random: () => number = Math.random,
  now = Date.now(),
): T[] {
  const ready = relayers.filter((r) => !benched(stats[r.url], now));
  const pool = ready.length ? [...ready] : [...relayers];
  const weight = (r: T) =>
    1 / relayerScore(1n, 1n, stats[r.url], stats[r.url]?.latencyMs ?? 0);
  const chosen: T[] = [];
  while (pool.length && chosen.length < count) {
    const total = pool.reduce((sum, r) => sum + weight(r), 0);
    let pick = random() * total;
    let index = pool.length - 1;
    for (let i = 0; i < pool.length; i++) {
      pick -= weight(pool[i]);
      if (pick < 0) {
        index = i;
        break;
      }
    }
    chosen.push(...pool.splice(index, 1));
  }
  return chosen;
}

/** Uniformly at random among the quotes scoring within `GOOD_SCORE_MARGIN` of the best. */
export function chooseRelayer<T extends { score: number }>(
  candidates: readonly T[],
  random: () => number = Math.random,
): T | undefined {
  if (!candidates.length) return undefined;
  const best = Math.min(...candidates.map((c) => c.score));
  const good = candidates.filter(
    (c) => c.score <= best * (1 + GOOD_SCORE_MARGIN),
  );
  return good[Math.min(good.length - 1, Math.floor(random() * good.length))];
}

// --- The fee cross-check ------------------------------------------------------------------

type Measurement = {
  operation: string | null;
  relayed: boolean;
  notes: number;
  gas: number;
};
/** The unwrap application adds WETH's withdraw, the ETH send and, at worst, a re-wrap. */
const UNWRAP_EXTRA_GAS = 150_000;

/** The most gas this deployment's measurements show for a relayed operation; undefined when
 * the operation was never measured. `notes` narrows to one or two input notes. */
export function measuredRelayedGas(
  operation: string,
  notes?: number,
): number | undefined {
  const base = operation === "unwrap" ? "withdraw" : operation;
  const rows = (measuredGas.measurements as Measurement[]).filter(
    (row) =>
      row.relayed &&
      row.operation === base &&
      (notes === undefined || row.notes === notes),
  );
  if (!rows.length && notes !== undefined) return measuredRelayedGas(operation);
  if (!rows.length) return undefined;
  return (
    Math.max(...rows.map((row) => row.gas)) +
    (operation === "unwrap" ? UNWRAP_EXTRA_GAS : 0)
  );
}

export class OverpricedQuoteError extends Error {
  constructor(readonly url: string) {
    super(
      en(
        "This relayer’s network cost is far above this app’s own gas reading.",
      ),
    );
    this.name = "OverpricedQuoteError";
  }
}

/** The largest network cost (wei) a quote may claim at this app's gas price. */
export function networkCostCeiling(
  gas: number,
  gasPriceWei: bigint,
  gasSlack = GAS_SLACK,
): bigint {
  const price =
    gasPriceWei > MIN_CEILING_GAS_PRICE_WEI
      ? gasPriceWei
      : MIN_CEILING_GAS_PRICE_WEI;
  return (
    (BigInt(Math.ceil(gas * gasSlack)) *
      price *
      BigInt(Math.round(PRICE_SLACK * 100))) /
    100n
  );
}

export class MissingCostError extends Error {
  constructor(readonly url: string) {
    super(en("This relayer's quote doesn't disclose its network cost."));
    this.name = "MissingCostError";
  }
}

/**
 * Checks a quote's disclosed execution cost against this app's own gas reading and the shipped
 * gas measurements. A quote without a disclosure, or claiming more than the ceiling, is refused.
 * When this app has no measurement for the operation or no gas reading of its own, the quote
 * passes unverified: the gap is ours, not the relayer's.
 * @returns whether the quote's cost could be verified.
 */
export function checkQuoteNetworkCost(
  url: string,
  quote: {
    operation: string;
    networkCost?: { executionWei: string; l1DataWei: string };
  },
  gasPriceWei: bigint | undefined,
  notes?: number,
  /** The deployment's chain: the measurements bound the gas only where they apply. */
  chainId?: number,
): boolean {
  if (!quote.networkCost) throw new MissingCostError(url);
  if (!gasPriceWei) return false;
  const measured =
    chainId === undefined || MEASURED_SCHEDULE_CHAINS.has(chainId);
  const gas = measured
    ? measuredRelayedGas(quote.operation, notes)
    : OFF_SCHEDULE_GAS;
  if (gas === undefined) return false;
  if (
    BigInt(quote.networkCost.executionWei) >
    networkCostCeiling(gas, gasPriceWei, measured ? GAS_SLACK : 1)
  )
    throw new OverpricedQuoteError(url);
  return true;
}

// --- Quote rounds -------------------------------------------------------------------------

export interface PooledQuote<Q> {
  relayer: RelayerInfo;
  quote: Q;
  latencyMs: number;
  score: number;
  verified: boolean;
}

/**
 * Asks every healthy relayer that offers `operation` for a quote at once, refuses quotes whose
 * network cost is out of line, scores the rest and picks one of the good ones at random.
 * `ask` validates each quote against the deployment (and throws if it doesn't match).
 */
export async function quoteFromPool<
  Q extends {
    fee: string;
    operation: string;
    networkCost?: { executionWei: string; l1DataWei: string };
  },
>(
  config: Config,
  options: {
    operation: string;
    ask: (relayer: RelayerInfo, signal: AbortSignal) => Promise<Q>;
    exclude?: readonly string[];
    /** This app's gas price (wei), for the cross-check. */
    gasPrice?: () => Promise<bigint | undefined>;
    notes?: number;
    request?: typeof fetch;
    random?: () => number;
    now?: () => number;
    timeoutMs?: number;
    /** How many relayers to ask first (`QUOTE_SUBSET`). */
    subset?: number;
  },
): Promise<{ chosen: PooledQuote<Q>; all: PooledQuote<Q>[] }> {
  const now = options.now ?? Date.now;
  const relayers = await healthyRelayers(config, {
    operation: options.operation,
    exclude: options.exclude,
    request: options.request,
    now,
  });
  if (!relayers.length) throw new NoRelayerError();
  const stats = readRelayerStats(config, now());
  const gasPrice = Promise.race([
    // This app's own reading; a slow or refusing RPC leaves the costs unverified.
    options.gasPrice?.() ?? Promise.resolve(undefined),
    new Promise<undefined>((done) =>
      setTimeout(done, options.timeoutMs ?? QUOTE_TIMEOUT_MS, undefined),
    ),
  ]).catch(() => undefined);
  const round = async (asked: readonly RelayerInfo[]) => {
    const [price, answers] = await Promise.all([
      gasPrice,
      Promise.allSettled(
        asked.map(async (relayer) => {
          const started = now();
          const signal = AbortSignal.timeout(
            options.timeoutMs ?? QUOTE_TIMEOUT_MS,
          );
          // A slow relayer is left out of this round rather than holding it up.
          const quote = await Promise.race([
            options.ask(relayer, signal),
            new Promise<never>((_, reject) =>
              signal.addEventListener("abort", () =>
                reject(new Error("The relayer took too long to quote.")),
              ),
            ),
          ]);
          return { relayer, quote, latencyMs: Math.max(0, now() - started) };
        }),
      ),
    ]);
    const usable: Omit<PooledQuote<Q>, "score">[] = [];
    let firstError: unknown;
    answers.forEach((answer, i) => {
      const url = asked[i].url;
      if (answer.status === "rejected") {
        firstError ??= answer.reason;
        recordRelayer(config, url, { kind: "failure" }, now());
        return;
      }
      try {
        const verified = checkQuoteNetworkCost(
          url,
          answer.value.quote,
          price,
          options.notes,
          config.fork?.chainId ?? config.chainId,
        );
        recordRelayer(
          config,
          url,
          { kind: "quote", latencyMs: answer.value.latencyMs },
          now(),
        );
        usable.push({ ...answer.value, verified });
      } catch (error) {
        firstError ??= error;
        recordRelayer(config, url, { kind: "failure" }, now());
      }
    });
    return { usable, firstError };
  };
  // A few relayers first; the rest only if none of those gave a usable quote.
  const first = quoteSubset(
    relayers,
    stats,
    options.subset ?? QUOTE_SUBSET,
    options.random,
    now(),
  );
  let { usable, firstError } = await round(first);
  if (!usable.length && first.length < relayers.length) {
    const rest = relayers.filter((r) => !first.includes(r));
    const second = await round(rest);
    usable = second.usable;
    firstError ??= second.firstError;
  }
  if (!usable.length)
    throw firstError instanceof Error ? firstError : new NoRelayerError();
  const reference = referenceFee(usable.map((e) => BigInt(e.quote.fee)));
  const all = usable.map((entry) => ({
    ...entry,
    score: relayerScore(
      BigInt(entry.quote.fee),
      reference,
      stats[entry.relayer.url],
      entry.latencyMs,
    ),
  }));
  return { chosen: chooseRelayer(all, options.random)!, all };
}

// --- Fan-out writes -----------------------------------------------------------------------

/**
 * Sends one write to every healthy relayer (optionally only those `accepts` admits) and reports
 * where it landed. It succeeds when at least one relayer took it; otherwise it throws the first
 * relayer's error, so callers keep their error messages.
 */
export async function fanOut<T>(
  config: Config,
  write: (relayer: RelayerInfo) => Promise<T>,
  options: {
    accepts?: (relayer: RelayerInfo) => boolean;
    request?: typeof fetch;
  } = {},
): Promise<{ results: { url: string; value: T }[]; failed: string[] }> {
  const relayers = (await healthyRelayers(config, options)).filter(
    (relayer) => options.accepts?.(relayer) ?? true,
  );
  if (!relayers.length) throw new NoRelayerError();
  const settled = await Promise.allSettled(relayers.map(write));
  const results: { url: string; value: T }[] = [];
  const failed: string[] = [];
  let firstError: unknown;
  settled.forEach((outcome, i) => {
    if (outcome.status === "fulfilled")
      results.push({ url: relayers[i].url, value: outcome.value });
    else {
      firstError ??= outcome.reason;
      failed.push(relayers[i].url);
    }
  });
  if (!results.length) throw firstError;
  return { results, failed };
}

/** How long one relayer may take to take a fanned-out write that is waited on. */
export const WRITE_TIMEOUT_MS = 15_000;

/**
 * Sends one write to every healthy relayer that `accepts` admits and resolves as soon as the
 * first one took it; the others carry on in the background. Each relayer has `timeoutMs`. It
 * rejects with the first error only when none took it.
 */
export async function fanOutFirst<T>(
  config: Config,
  write: (relayer: RelayerInfo) => Promise<T>,
  options: {
    accepts?: (relayer: RelayerInfo) => boolean;
    request?: typeof fetch;
    timeoutMs?: number;
  } = {},
): Promise<{ url: string; value: T; relayers: string[] }> {
  const relayers = (await healthyRelayers(config, options)).filter(
    (relayer) => options.accepts?.(relayer) ?? true,
  );
  if (!relayers.length) throw new NoRelayerError();
  const timeoutMs = options.timeoutMs ?? WRITE_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    let failed = 0;
    let firstError: unknown;
    let done = false;
    for (const relayer of relayers) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      Promise.race([
        write(relayer),
        new Promise<never>((_, fail) => {
          timer = setTimeout(
            () => fail(new Error("The relayer didn't answer in time.")),
            timeoutMs,
          );
        }),
      ])
        .then((value) => {
          if (done) return;
          done = true;
          resolve({
            url: relayer.url,
            value,
            relayers: relayers.map((r) => r.url),
          });
        })
        .catch((error) => {
          firstError ??= error;
          if (++failed === relayers.length && !done) reject(firstError);
        })
        .finally(() => clearTimeout(timer));
    }
  });
}

// --- Re-prove after a stall, and the in-flight race ------------------------------------------

/** The states of an action that left this device (W1's in-flight records). */
export type InFlightState =
  | "proved"
  | "submitted"
  | "broadcast"
  | "mined"
  | "expired"
  | "replaced";

export interface InFlightRecord {
  /** The relayer's quote id. */
  id: string;
  /** The relayer's origin, or "wallet". */
  relayer: string;
  operation: string;
  /** Unix seconds after which it can no longer execute. */
  deadline: number;
  /** The account checkpoint nullifier the proof spends (public word 66). Every proof made from the
   * same checkpoint spends it, so at most one of them lands: the first spend wins. */
  accountNullifier: string;
  /** The checkpoint the proof creates (public word 67): the account's checkpoint once it landed. */
  nextAccount: string;
  state: InFlightState;
  transactionHash?: string;
  /** The record that re-proved this one after it stalled. */
  replacedBy?: string;
}

/**
 * Durable records of actions in flight, saved before submission and backed up with the account.
 * The wallet's own records (`PositionWallet.inFlight`, joined by `accountNullifier`) implement
 * it in `in-flight.ts`; `vaultInFlightRecords` (position-relay.ts) is the relay-side copy kept
 * in the account vault. Ids here are relayer quote ids.
 */
export interface InFlightRecords {
  saved(id: string): Promise<InFlightRecord | undefined>;
  /** Durably saves a record before its request leaves this device. */
  record(record: InFlightRecord): Promise<void>;
  /** Moves a record forward. "replaced" is the chain's to decide, on sync. */
  mark(
    id: string,
    state: InFlightState,
    patch?: { transactionHash?: string; replacedBy?: string },
  ): Promise<void>;
}

/** The account's live main checkpoint, as the last wallet sync read it from the chain. */
export interface LiveCheckpoint {
  nullifier: string;
  commitment: string;
}

export type RaceOutcome = "won" | "lost" | "open";

/**
 * Who won a re-prove race, from the account's own synced checkpoint and the transactions seen
 * confirmed (no per-nullifier RPC query). A record won when its transaction confirmed or the live
 * checkpoint is the one it creates. It lost when a sibling spending the same checkpoint won, or
 * when that checkpoint is no longer live and it did not win. Otherwise it may still land.
 */
export function raceOutcomes(
  records: readonly InFlightRecord[],
  live: LiveCheckpoint | undefined,
  confirmed: ReadonlySet<string>,
): Map<string, RaceOutcome> {
  const won = new Set(
    records
      .filter(
        (r) =>
          confirmed.has(r.id) ||
          r.state === "mined" ||
          (live !== undefined && live.commitment === r.nextAccount),
      )
      .map((r) => r.id),
  );
  const result = new Map<string, RaceOutcome>();
  for (const r of records) {
    if (won.has(r.id)) {
      result.set(r.id, "won");
      continue;
    }
    const siblingWon = records.some(
      (other) =>
        other.id !== r.id &&
        won.has(other.id) &&
        other.accountNullifier === r.accountNullifier,
    );
    const spent = live !== undefined && live.nullifier !== r.accountNullifier;
    result.set(r.id, siblingWon || spent ? "lost" : "open");
  }
  return result;
}

/**
 * Runs a relayed action and, when its relayer stalls, proves it again for the next relayer:
 * `attempt` receives the relayers to avoid and the checkpoint nullifier the new proof must spend
 * (the stalled one's, so the two cannot both land). After `maxRelayers` relayers, or when none
 * is left, `wallet` (the user's own wallet, if they have ETH) gets the last try.
 */
export async function withRelayFailover<T>(
  config: Config,
  attempt: (route: {
    exclude: string[];
    accountNullifier?: string;
  }) => Promise<T>,
  options: {
    maxRelayers?: number;
    wallet?: (accountNullifier?: string) => Promise<T>;
    onStall?: (error: RelayStalledError) => void;
    /** Before the action is proved again: release the stalled record's notes (they stay spent
     * by whichever proof lands first) so the re-proof can use them. */
    beforeRetry?: (accountNullifier?: string) => Promise<void>;
  } = {},
): Promise<T> {
  const exclude: string[] = [];
  let accountNullifier: string | undefined;
  const fallback = async () => {
    await options.beforeRetry?.(accountNullifier);
    return options.wallet!(accountNullifier);
  };
  for (let tries = 0; ; tries++) {
    try {
      if (tries > 0) await options.beforeRetry?.(accountNullifier);
      return await attempt({ exclude: [...exclude], accountNullifier });
    } catch (error) {
      if (error instanceof NoRelayerError && tries > 0 && options.wallet)
        return fallback();
      if (!(error instanceof RelayStalledError)) throw error;
      recordRelayer(config, error.relayer, { kind: "stall" });
      exclude.push(error.relayer);
      accountNullifier ??= error.accountNullifier;
      options.onStall?.(error);
      if (tries + 1 >= (options.maxRelayers ?? 3)) {
        if (options.wallet) return fallback();
        throw error;
      }
    }
  }
}
