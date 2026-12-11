import { useRef, useState } from "react";
import { say, t } from "../../shared/i18n/core";
import { networkName } from "./network";
import { WalletForkMismatchError } from "./rpc";
import type { Config } from "./types";
import { ensureWalletNetwork, type ConnectedWallet } from "./wallet";
import { walletError } from "./wallet-errors";

export interface WalletNetworkSwitch {
  label: string;
  pending: boolean;
  message?: string;
  run: () => void;
}

/** One wallet request and its feedback, shared by the header and any open form. */
export function useWalletNetworkSwitch(
  connection: ConnectedWallet | undefined,
  config: Config,
  onSwitched: (connection: ConnectedWallet) => void,
): WalletNetworkSwitch | undefined {
  const pending = useRef<ConnectedWallet>(undefined);
  const [progress, setProgress] = useState<{
    connection: ConnectedWallet;
    pending: boolean;
    message: string;
  }>();
  if (connection?.connector !== "injected") return undefined;
  const rpc = config.local
    ? new URL(config.walletRpcUrl ?? config.rpcUrl)
    : undefined;
  const target = rpc?.port ? `localhost:${rpc.port}` : say(networkName(config));
  const current = progress?.connection === connection ? progress : undefined;
  function run() {
    const wallet = connection;
    if (!wallet || pending.current) return;
    pending.current = wallet;
    const report = (message: string, busy: boolean) =>
      setProgress({ connection: wallet, pending: busy, message });
    report(t("Waiting for wallet…"), true);
    void ensureWalletNetwork(wallet, config, {
      onProgress: (message) => report(say(message), true),
    })
      .then(
        () => {
          setProgress(undefined);
          onSwitched(wallet);
        },
        (error: unknown) =>
          report(
            say(
              error instanceof WalletForkMismatchError
                ? error.message
                : walletError(error),
            ),
            false,
          ),
      )
      .finally(() => {
        pending.current = undefined;
      });
  }
  return {
    label: current?.pending
      ? t("Waiting for wallet…")
      : t("Switch to {network}", { network: target }),
    pending: Boolean(current?.pending),
    message: current?.message,
    run,
  };
}
