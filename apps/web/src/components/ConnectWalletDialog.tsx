import { ActionError } from "./ActionError";
import { useEffect, useRef, useState } from "react";
import type { Config } from "../types";
import { connectInjected, type ConnectedWallet } from "../wallet";
import { rememberWallet, type WalletLink } from "../wallet-connection";
import { walletError } from "../wallet-errors";
import type { InjectedWallet } from "../injected-wallets";
import { Modal } from "./Modal";
import { WalletOptions } from "./WalletOptions";
import { t } from "../../../shared/i18n/core";

export default function ConnectWalletDialog({
  config,
  close,
  connected,
  sandbox = false,
}: {
  config: Config;
  close: () => void;
  connected: (wallet: WalletLink) => void;
  sandbox?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [waiting, setWaiting] = useState(false);
  const active = useRef(true);
  const connecting = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  async function connect(kind: "injected", selected?: InjectedWallet) {
    if (connecting.current) return;
    connecting.current = true;
    setBusy(true);
    setError("");
    setWaiting(false);
    const timer = setTimeout(() => {
      if (active.current) setWaiting(true);
    }, 12000);
    let wallet: ConnectedWallet | undefined;
    try {
      wallet = await connectInjected(config, selected);
      if (!active.current) {
        await wallet.disconnect?.();
        return;
      }
      connected(rememberWallet(wallet, kind, config));
    } catch (error) {
      if (active.current) setError(walletError(error));
    } finally {
      clearTimeout(timer);
      connecting.current = false;
      if (active.current) {
        setBusy(false);
        setWaiting(false);
      }
    }
  }
  return (
    <Modal
      title={t("Connect wallet")}
      subtitle={
        sandbox
          ? t(
              "Connecting takes you out of the sandbox and into your real account.",
            )
          : t(
              "Connect your real wallet. No signature or transaction is required.",
            )
      }
      close={close}
      compact
      className="wallet-modal"
    >
      <WalletOptions
        busy={busy}
        connect={(kind, wallet) => void connect(kind, wallet)}
      />
      {busy && (
        <p role="status" className="wallet-connection-status">
          {waiting
            ? t(
                "Still waiting. Open your wallet to approve or decline the request. You can close this dialog to cancel here.",
              )
            : t("Open your wallet to approve the connection…")}
        </p>
      )}
      <ActionError message={error} />
      <p className="fine-print">
        {t("Your wallet stays in control. Connecting does not move funds.")}
      </p>
    </Modal>
  );
}
