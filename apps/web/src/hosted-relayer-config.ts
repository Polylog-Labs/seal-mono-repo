import { isRelayerKey } from "./relayer-key.ts";

/** Public deployment binding only. Never accepts credentials or private keys. */
export interface HostedRelayerSettings {
  chainId: number;
  pool: string;
  url: string;
  submissionKey: string;
}

export function hostedRelayerSettings(
  encoded?: string,
): HostedRelayerSettings | undefined {
  if (!encoded) return undefined;
  try {
    const value = JSON.parse(encoded) as HostedRelayerSettings;
    const url = new URL(value.url);
    if (
      Object.keys(value).sort().join(",") !==
        "chainId,pool,submissionKey,url" ||
      ![1, 8453, 11155111].includes(value.chainId) ||
      url.protocol !== "https:" ||
      url.origin !== value.url ||
      url.username ||
      url.password ||
      !/^0x[\da-f]{40}$/i.test(value.pool) ||
      /^0x0+$/i.test(value.pool) ||
      !isRelayerKey(value.submissionKey)
    )
      throw new Error();
    return value;
  } catch {
    throw new Error(
      "Invalid VITE_SEAL_RELAYER. Use the generated public frontend setting.",
    );
  }
}

export function bindHostedRelayer<
  T extends {
    chainId: number;
    pool: string;
    local?: boolean;
    preview?: boolean;
    relayerUrl?: string;
    relayerSubmissionKey?: string;
  },
>(deployments: T[], encoded?: string): T[] {
  const setting = hostedRelayerSettings(encoded);
  if (!setting) return deployments;
  const relay = setting;
  let matched = false;
  const result = deployments.map((config) => {
    if (
      config.local ||
      config.preview ||
      config.chainId !== relay.chainId ||
      config.pool.toLowerCase() !== relay.pool.toLowerCase()
    )
      return config;
    if (
      config.relayerUrl &&
      (config.relayerUrl !== relay.url ||
        config.relayerSubmissionKey !== relay.submissionKey)
    )
      throw new Error(
        "Conflicting intent service configuration. Select one transport and deployment identity.",
      );
    matched = true;
    return {
      ...config,
      relayerUrl: relay.url,
      relayerTransport: "private-queue",
      relayerSubmissionKey: relay.submissionKey,
    };
  });
  if (!matched)
    throw new Error(
      "Private intent service does not match the selected deployment.",
    );
  return result;
}
