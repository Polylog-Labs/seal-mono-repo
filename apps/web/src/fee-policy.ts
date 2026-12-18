import { en } from "../../shared/i18n/core";
import { useEffect, useState } from "react";
import {
  readProtocolFees,
  MAX_PROTOCOL_FEE_BPS,
  type ProtocolFeeContracts,
  type ProtocolFeeSnapshot,
} from "@seal-pool/sdk/protocol-fees";
import type { Config } from "./types";

export const feePercent = (bps: number) => `${bps / 100}%`;
/** A fee rate as the app shows it: "No protocol fee" at 0. */
export const feeText = (bps: number) =>
  bps === 0 ? en("No protocol fee") : feePercent(bps);
export const feeReadError = en(
  "Current fees could not be refreshed. Transaction quotes always check onchain rates.",
);
/** The fee contract a deployment names: its intent adapter. */
export function feeContracts(config: Config): ProtocolFeeContracts {
  return { intentAdapter: config.walletDeployment?.intents };
}
/** The sandbox has no chain: its demo swap rate stands in for the fill fee. */
export function sandboxFees(config: Config): ProtocolFeeSnapshot {
  const none = { bps: 0, availableAt: 0 };
  return {
    block: 0,
    intentFill: {
      bps: config.protocolFees?.otherSwapBps ?? 0,
      cap: MAX_PROTOCOL_FEE_BPS,
      pending: none,
    },
  };
}
const cache = new Map<
  string,
  {
    value?: ProtocolFeeSnapshot;
    at: number;
    pending?: Promise<ProtocolFeeSnapshot>;
  }
>();
export function useProtocolFees(config: Config) {
  const contracts = feeContracts(config);
  const key = `${config.chainId}:${contracts.intentAdapter}`;
  const [state, setState] = useState<{
    key: string;
    value?: ProtocolFeeSnapshot;
    error?: string;
  }>({
    key,
    value: config.preview ? sandboxFees(config) : cache.get(key)?.value,
  });
  useEffect(() => {
    if (config.preview) {
      setState({ key, value: sandboxFees(config) });
      return;
    }
    let active = true;
    async function refresh() {
      if (document.visibilityState === "hidden") return;
      let entry = cache.get(key);
      if (!entry) {
        entry = { at: 0 };
        cache.set(key, entry);
      }
      try {
        if (!entry.value || Date.now() - entry.at > 15000) {
          entry.pending ??= import("./rpc").then(({ accountRpc }) =>
            readProtocolFees(accountRpc(config), contracts),
          );
          entry.value = await entry.pending;
          entry.at = Date.now();
        }
        if (active) setState({ key, value: entry.value });
      } catch {
        if (active)
          setState({
            key,
            value: entry.value,
            error: feeReadError,
          });
      } finally {
        entry.pending = undefined;
      }
    }
    void refresh();
    const timer = setInterval(refresh, 30000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [config, key]);
  return state.key === key
    ? state
    : { key, value: config.preview ? sandboxFees(config) : undefined };
}

const intentFees = new Map<
  string,
  { bps?: number; at: number; pending?: Promise<number> }
>();
/**
 * The intent adapter's fill fee in basis points (`feeBps()`), which the swap ticket prices a
 * market swap's expected amount with: one read of the chain, again after 30 seconds while the
 * page is shown; the sandbox's demo rate in the sandbox. Undefined until it is read, and while it
 * can't be (the last rate read stays). The review reads it again before anything is placed.
 */
export function useIntentFeeBps(config: Config): number | undefined {
  const adapter = config.walletDeployment?.intents;
  const key = `${config.chainId}:${adapter}`;
  const [state, setState] = useState<{ key: string; bps?: number }>(() => ({
    key,
    bps: intentFees.get(key)?.bps,
  }));
  useEffect(() => {
    if (config.preview || !adapter) return;
    let active = true;
    async function refresh() {
      if (document.visibilityState === "hidden") return;
      let entry = intentFees.get(key);
      if (!entry) {
        entry = { at: 0 };
        intentFees.set(key, entry);
      }
      try {
        if (entry.bps === undefined || Date.now() - entry.at > 30_000) {
          entry.pending ??= (async () => {
            const [{ accountRpc }, { Contract }] = await Promise.all([
              import("./rpc"),
              import("ethers"),
            ]);
            const bps = Number(
              await new Contract(
                adapter!,
                ["function feeBps() view returns (uint16)"],
                accountRpc(config),
              ).feeBps(),
            );
            if (!Number.isInteger(bps) || bps < 0 || bps > MAX_PROTOCOL_FEE_BPS)
              throw new Error("Invalid intent fee");
            return bps;
          })();
          entry.bps = await entry.pending;
          entry.at = Date.now();
        }
      } catch {
        /* The last rate read stays; the review reads it again. */
      } finally {
        entry.pending = undefined;
      }
      if (active) setState({ key, bps: entry.bps });
    }
    void refresh();
    const timer = setInterval(refresh, 30_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [config, key, adapter]);
  if (config.preview) return sandboxFees(config).intentFill?.bps ?? 0;
  return state.key === key ? state.bps : intentFees.get(key)?.bps;
}
