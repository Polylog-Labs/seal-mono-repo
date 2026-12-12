import type { Config } from "./types";
import { isMirrorHost, pageOrigin } from "./mirror-host";
import { relayerStatus } from "./relayer-availability";
import { isSoundRelayerKey } from "./relayer-key";

/** One relayer serves one pool, so the choice is kept per chain and pool. */
export const relayerPreferenceKey = (config: Config) =>
  `seal:relayer:v1:${config.chainId}:${config.local ? config.deploymentId : config.pool.toLowerCase()}`;

const loopback = (url: URL) =>
  ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);

/** HTTPS origins only. Plain HTTP is accepted for this page's own origin on a
 * Tor or IPFS mirror (the mirror serves the relayer API itself), and for
 * loopback on a local deployment. */
export function normalizeRelayerUrl(
  value: string,
  config: Config,
  origin = pageOrigin(),
) {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error(
      "Enter the relayer’s full address, starting with https://.",
    );
  }
  if (value.length > 2048 || url.username || url.password)
    throw new Error(
      "Relayer addresses with a user name or password are not supported.",
    );
  if (url.pathname !== "/" || url.search || url.hash)
    throw new Error(
      "Use the relayer’s address only, such as https://relayer.example, with no path.",
    );
  const mirror = url.origin === origin && isMirrorHost(url.hostname);
  if (config.local) {
    if (!loopback(url))
      throw new Error(
        "A local deployment needs a relayer on localhost or 127.0.0.1.",
      );
  } else if (url.protocol !== "https:" && !mirror)
    throw new Error(
      "Use HTTPS. Plain HTTP works only for this site’s own address on a Tor or IPFS mirror.",
    );
  return url.origin;
}

export function savedRelayerUrl(config: Config): string | undefined {
  if (config.preview) return;
  try {
    return localStorage.getItem(relayerPreferenceKey(config)) || undefined;
  } catch {
    return;
  }
}

/** Applied before relayer discovery. A custom relayer is always asked for its
 * own encryption key at /relay/info (chain and pool checked there); the
 * deployment's pinned key belongs to the default relayer and is dropped. */
export function withCustomRelayer(config: Config): Config {
  const saved = savedRelayerUrl(config);
  if (!saved) return config;
  let relayerUrl: string;
  try {
    relayerUrl = normalizeRelayerUrl(saved, config);
  } catch {
    // A corrupt preference must not fall back to the default relayer.
    relayerUrl = config.local
      ? "http://127.0.0.1:9"
      : "https://invalid.invalid";
  }
  const { relayerSubmissionKey: _pinned, ...custom } = config;
  return {
    ...custom,
    relayerUrl,
    relayerTransport: "private-queue",
    relayerDiscoverKey: true,
  };
}

export function saveRelayerUrl(config: Config, url?: string) {
  const value = url ? normalizeRelayerUrl(url, config) : undefined;
  try {
    if (value) localStorage.setItem(relayerPreferenceKey(config), value);
    else localStorage.removeItem(relayerPreferenceKey(config));
  } catch {
    throw new Error(
      "Could not save this setting. Allow browser storage and try again.",
    );
  }
}

export interface RelayerCheck {
  url: string;
  mode: string;
  operations: string[];
}

/** One /relay/info read from the chosen relayer: same transport, chain and pool. */
export async function testRelayerConnection(
  config: Config,
  url: string,
  signal: AbortSignal,
  request: typeof fetch = fetch,
): Promise<RelayerCheck> {
  let response: Response;
  try {
    response = await request(`${url}/relay/info`, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      cache: "no-store",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "error",
    });
  } catch {
    signal.throwIfAborted();
    throw new Error(
      "Couldn’t reach this relayer. Check the address, and that it allows requests from this site.",
    );
  }
  if (!response.ok)
    throw new Error(
      `The relayer answered ${response.status}. Check the address.`,
    );
  let info: Record<string, unknown>;
  try {
    info = await response.json();
  } catch {
    throw new Error("This address doesn’t serve a SEAL relayer.");
  }
  if (String(info?.chainId) !== String(config.chainId))
    throw new Error(
      `Wrong network: this relayer doesn’t serve ${config.chainName}.`,
    );
  if (String(info.pool).toLowerCase() !== config.pool.toLowerCase())
    throw new Error("This relayer serves a different SEAL deployment.");
  if (
    relayerStatus(info, {
      chainId: config.chainId,
      pool: config.pool,
      submissionKey: String(info.submissionKey),
    }) !== "Reachable" ||
    !(await isSoundRelayerKey(info.submissionKey))
  )
    throw new Error("This relayer’s description is incomplete or unsupported.");
  return {
    url,
    mode: String(info.mode),
    operations: info.operations as string[],
  };
}
