import { ChevronRight, Wallet } from "lucide-react";
import { useInjectedWallets, type InjectedWallet } from "../injected-wallets";
import { t } from "../../../shared/i18n/core";
export function WalletOptions({
  busy,
  connect,
}: {
  busy: boolean;
  connect: (kind: "injected", wallet?: InjectedWallet) => void;
}) {
  const wallets = useInjectedWallets();
  return (
    <div className="wallet-options">
      {wallets.map((wallet) => (
        <button
          type="button"
          key={wallet.id}
          className="wallet-option"
          disabled={busy}
          onClick={() => connect("injected", wallet)}
        >
          <Wallet size={23} />
          <span>
            <strong>{wallet.name}</strong>
            <small>{t("Connect your browser wallet")}</small>
          </span>
          <ChevronRight size={18} />
        </button>
      ))}
      <p className="fine-print">
        {t(
          "SEAL connects directly to installed EVM wallets. WalletConnect is disabled to avoid its connection relay.",
        )}
      </p>
      {!wallets.length && (
        <div className="wallet-not-found">
          <strong>{t("Open SEAL in your wallet")}</strong>
          <p>
            {t(
              "On your phone, open this page inside MetaMask, Rainbow, or another EVM wallet’s browser. On a computer, install a wallet extension and reload.",
            )}
          </p>
          <a
            href="https://metamask.io/download/"
            target="_blank"
            rel="noreferrer"
          >
            {t("Get MetaMask ↗")}
          </a>
        </div>
      )}
    </div>
  );
}
