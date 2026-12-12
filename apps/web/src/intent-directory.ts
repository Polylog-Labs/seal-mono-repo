import { en } from "../../shared/i18n/core";
import type { Config } from "./types";
import {
  readRelayerInfo,
  NoRelayerError,
  relayerEndpoints,
  relayerOrigin,
  RelayerCheckError,
  type RelayerEndpoint,
  type RelayerInfo,
} from "./relayer-pool";

const REFRESH_MS = 30_000;
const MAX_AGE_MS = 24 * 60 * 60_000;

export type IntentDirectory = {
  primary?: RelayerInfo;
  problem?: RelayerCheckError;
  peers: string[];
  /** Time the primary most recently supplied these peers. */
  observed?: number;
  cached?: boolean;
};

function peerOrigins(config: Config, values: unknown): string[] {
  if (!Array.isArray(values) || values.length > 8) return [];
  const peers = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string" || value.length > 2048) continue;
    const origin = relayerOrigin(value, config);
    if (
      !origin ||
      (config.relayerUrl && origin === relayerOrigin(config.relayerUrl, config))
    )
      continue;
    const url = new URL(origin);
    // A public hub cannot direct the browser to loopback, an IP literal or a local hostname.
    // Operators can still select their own private endpoint explicitly in Settings.
    if (
      config.local
        ? !["http:", "https:"].includes(url.protocol)
        : url.protocol !== "https:" ||
          !/\.[a-z]{2,}$/i.test(url.hostname) ||
          /\.(?:local|localhost|internal|lan|home\.arpa)$/i.test(url.hostname)
    )
      continue;
    peers.add(origin);
  }
  return [...peers];
}

const snapshots = new Map<
  string,
  { at: number; result: Promise<IntentDirectory> }
>();
const lastSeen = new Map<string, { observed: number; peers: string[] }>();

function servesIntentBook(config: Config, relayer: RelayerInfo) {
  // A hash-based relayer serves the pool its info names, which `readRelayerInfo` checked.
  if (config.sealPool) return relayer.stack === "hash-based";
  return (
    !!config.walletDeployment?.intents &&
    relayer.intentAdapter?.toLowerCase() ===
      config.walletDeployment.intents.toLowerCase()
  );
}

/** Only a checked primary may introduce peers. Its list is isolated from every private transport. */
export async function intentDirectory(
  config: Config,
  request: typeof fetch = fetch,
): Promise<IntentDirectory> {
  const origin = config.relayerUrl && relayerOrigin(config.relayerUrl, config);
  const primary = relayerEndpoints(config).find(({ url }) => url === origin);
  if (!primary || !config.walletDeployment?.intents) return { peers: [] };
  const key = [
    "seal:intent-peers:v1",
    config.deploymentId,
    config.chainId,
    config.pool.toLowerCase(),
    config.walletDeployment.intents.toLowerCase(),
    primary.url,
  ].join(":");
  const healthKey = key + ":" + (primary.pinnedKey ?? "");
  const previous = snapshots.get(healthKey);
  if (previous && Date.now() - previous.at < REFRESH_MS) return previous.result;

  async function refresh(endpoint: RelayerEndpoint): Promise<IntentDirectory> {
    try {
      const info = await readRelayerInfo(config, endpoint, { request });
      if (!servesIntentBook(config, info))
        throw new RelayerCheckError(
          endpoint.url,
          "invalid",
          en("This relayer serves a different intent adapter."),
        );
      const observed = Date.now();
      const peers = peerOrigins(config, info.intentPeers);
      const snapshot = { observed, peers };
      lastSeen.set(key, snapshot);
      try {
        localStorage.setItem(key, JSON.stringify(snapshot));
      } catch {
        /* Memory still works. */
      }
      return { primary: info, ...snapshot };
    } catch (error) {
      const problem =
        error instanceof RelayerCheckError
          ? error
          : new RelayerCheckError(
              endpoint.url,
              "offline",
              en("The hub did not answer."),
            );
      if (problem.problem !== "offline") {
        lastSeen.delete(key);
        try {
          localStorage.removeItem(key);
        } catch {
          /* Optional cache. */
        }
        return { problem, peers: [] };
      }
      try {
        const saved =
          lastSeen.get(key) ?? JSON.parse(localStorage.getItem(key) ?? "null");
        const age = Date.now() - saved?.observed;
        if (
          Number.isSafeInteger(saved?.observed) &&
          age >= 0 &&
          age < MAX_AGE_MS
        )
          return {
            problem,
            observed: saved.observed,
            peers: peerOrigins(config, saved.peers),
            cached: true,
          };
      } catch {
        /* Missing storage or malformed cache. */
      }
      return { problem, peers: [] };
    }
  }
  const result = refresh(primary);
  snapshots.set(healthKey, { at: Date.now(), result });
  return result;
}

export function intentFallbacks(config: Config, directory: IntentDirectory) {
  const hub = config.relayerUrl && relayerOrigin(config.relayerUrl, config);
  const configured = relayerEndpoints(config).filter(({ url }) => url !== hub);
  const known = new Set(configured.map(({ url }) => url));
  return [
    ...configured,
    ...directory.peers
      .filter((url) => !known.has(url))
      .map((url) => ({ url, source: "peer" as const })),
  ];
}

/** Keep each operation on one hub, including all pages of a cursor or an admission challenge. */
export async function withIntentHub<T>(
  config: Config,
  perform: (url: string) => Promise<T>,
  request: typeof fetch = fetch,
  signal?: AbortSignal,
) {
  const directory = await intentDirectory(config, request);
  const candidates = [
    ...(directory.primary ? [directory.primary] : []),
    ...intentFallbacks(config, directory),
  ];
  let failure: unknown = directory.problem;
  const attempted: string[] = [];
  for (const candidate of candidates) {
    signal?.throwIfAborted();
    try {
      const info =
        candidate === directory.primary
          ? directory.primary
          : await readRelayerInfo(config, candidate, { request, signal });
      if (!servesIntentBook(config, info)) continue;
      attempted.push(info.url);
      const value = await perform(info.url);
      return { value, url: info.url, attempted };
    } catch (error) {
      const status = (error as { status?: number })?.status;
      if (status && status < 500 && status !== 408) throw error;
      failure = error;
    }
  }
  throw failure ?? new NoRelayerError();
}
