import type { Config } from "./types";

export const rpcPreferenceKey = (
  config: Pick<Config, "chainId"> &
    Partial<Pick<Config, "local" | "deploymentId">>,
) =>
  `seal:rpc:v1:${config.chainId}:${config.local ? config.deploymentId : "network"}`;

export function normalizeRpcUrl(value: string, config: Config) {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("Enter a complete HTTPS RPC URL.");
  }
  const loopback = ["localhost", "127.0.0.1"].includes(url.hostname);
  if (
    value.length > 2048 ||
    url.username ||
    url.password ||
    url.hash ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
    (config.local && !loopback)
  )
    throw new Error(
      "Use HTTPS, or HTTP on localhost / 127.0.0.1 for testing. Local deployments require a loopback RPC. URL passwords and fragments are not supported.",
    );
  return url.href;
}

export function savedRpcUrl(config: Config): string | undefined {
  if (config.preview) return;
  try {
    return localStorage.getItem(rpcPreferenceKey(config)) || undefined;
  } catch {
    return;
  }
}

/** An RPC that keeps the full event history, asked only for logs the RPC in use pruned. */
export const historyRpcKey = (config: Parameters<typeof rpcPreferenceKey>[0]) =>
  `${rpcPreferenceKey(config)}:history`;

export function savedHistoryRpcUrl(config: Config): string | undefined {
  if (config.preview) return;
  try {
    const saved = localStorage.getItem(historyRpcKey(config));
    return saved ? normalizeRpcUrl(saved, config) : undefined;
  } catch {
    return;
  }
}

export function saveHistoryRpcUrl(config: Config, url?: string) {
  const value = url ? normalizeRpcUrl(url, config) : undefined;
  try {
    if (value) localStorage.setItem(historyRpcKey(config), value);
    else localStorage.removeItem(historyRpcKey(config));
  } catch {
    throw new Error(
      "Could not save this setting. Allow browser storage and try again.",
    );
  }
}

/** Applied before creating any app provider. Never retain public fallbacks for
 * a user-selected endpoint, including when that endpoint is unavailable. The
 * user's own history RPC is theirs too, so it stays. */
export function withCustomRpc(config: Config): Config {
  const saved = savedRpcUrl(config);
  // A pool with a safety policy reads every endpoint by the policy's rules.
  const history = config.rpcPolicy ? undefined : savedHistoryRpcUrl(config);
  if (!saved)
    return history
      ? {
          ...config,
          rpcFallbacks: [...new Set([history, ...(config.rpcFallbacks ?? [])])],
        }
      : config;
  let rpcUrl: string;
  try {
    rpcUrl = normalizeRpcUrl(saved, config);
  } catch {
    // A corrupt preference must not silently leak reads to default RPCs.
    // Keep Settings usable so the user can replace or remove it.
    rpcUrl = "https://invalid.invalid/";
  }
  return { ...config, rpcUrl, walletRpcUrl: rpcUrl, rpcFallbacks: history ? [history] : [] };
}

export function saveRpcUrl(config: Config, url?: string) {
  try {
    if (url)
      localStorage.setItem(
        rpcPreferenceKey(config),
        normalizeRpcUrl(url, config),
      );
    else localStorage.removeItem(rpcPreferenceKey(config));
  } catch {
    throw new Error(
      "Could not save this setting. Allow browser storage and try again.",
    );
  }
}

export function returnToRpcSettings() {
  try {
    sessionStorage.setItem("seal:rpc-settings-return", "1");
  } catch {
    /* Optional navigation. */
  }
}

/** Whether the last reload came from saving these settings, without clearing it. */
export function pendingRpcSettingsReturn() {
  try {
    return sessionStorage.getItem("seal:rpc-settings-return") === "1";
  } catch {
    return false;
  }
}

export function consumeRpcSettingsReturn() {
  try {
    const saved = sessionStorage.getItem("seal:rpc-settings-return");
    sessionStorage.removeItem("seal:rpc-settings-return");
    return saved === "1";
  } catch {
    return false;
  }
}
