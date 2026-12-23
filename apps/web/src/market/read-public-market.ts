import { readStakingRate, type StakingRate } from "../steth-apr";
import { readNetworkGas } from "../../server/network-gas";
import { loadSandboxConfig } from "../config";
import { isMirrorHost } from "../mirror-host";
import { appShell } from "../platform/shell";
import type { PublicGas } from "../public-gas";
import { readPublicRates, type PublicRate } from "../public-rates";
import { normalizeRpcUrl, rpcPreferenceKey } from "../rpc-preferences";

type MarketData = {
  staking?: StakingRate;
  gas?: PublicGas;
  rates?: PublicRate[];
};

/** Only canonical public-market addresses are queried. A custom network RPC also
 * applies to reference markets when the wallet is currently on another chain. */
export async function readPublicMarket(
  kind: keyof MarketData,
  chainId: number,
  signal: AbortSignal,
): Promise<MarketData> {
  if (chainId !== 1 && (chainId !== 8453 || kind === "staking"))
    throw new Error("Unsupported public market network.");
  let custom: string | null = null;
  try {
    custom = localStorage.getItem(rpcPreferenceKey({ chainId }));
  } catch {
    // Read-only mirrors also work without local storage.
  }
  // Mirrors and the app have no market API of their own: they read the chain, as below.
  if (!custom && !isMirrorHost() && !appShell) {
    const network =
      kind === "gas" || chainId !== 1 ? `&chainId=${chainId}` : "";
    const response = await fetch(`/api/market?kind=${kind}${network}`, {
      signal,
      credentials: "omit",
      referrerPolicy: "no-referrer",
    });
    if (!response.ok) throw new Error("Public market unavailable.");
    return response.json();
  }
  const path =
    chainId === 1 ? "/preview-config.json" : "/preview-base-config.json";
  const market = await loadSandboxConfig(signal, path);
  if (market.chainId !== chainId)
    throw new Error("Unexpected market configuration.");
  const config = custom
    ? { ...market, rpcUrl: normalizeRpcUrl(custom, market) }
    : market;
  if (kind === "staking")
    return { staking: await readStakingRate(config.rpcUrl, signal) };
  if (kind === "rates") return { rates: await readPublicRates(config, signal) };
  return { gas: await readNetworkGas(config.rpcUrl, chainId, signal) };
}
