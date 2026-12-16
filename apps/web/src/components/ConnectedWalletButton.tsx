import { popupType } from "../../../shared/apple-webkit";
import { useEffect, useId, useRef, useState } from "react";
import { ArrowRightLeft, Wallet } from "lucide-react";
import type { WalletLink } from "../wallet-connection";
import type { InjectedWallet } from "../injected-wallets";
import { AddressAvatar } from "./AddressAvatar";
import type { WalletNetworkSwitch } from "../use-wallet-network-switch";
import { t } from "../../../shared/i18n/core";
import "./wallet-pill.css";

const short = (address: string) =>
  `${address.slice(0, 6)}…${address.slice(-4)}`;

/**
 * The header's wallet pill before a wallet is connected. While the wallet's own prompt is open it
 * says so, instead of opening a progress panel that would move the page. With several browser
 * wallets and none chosen yet, it lists them in a menu under the pill.
 */
export function ConnectWalletButton({
  onClick,
  disabled,
  checking = false,
  connecting = false,
  reconnect = false,
  choosing = false,
  wallets = [],
  choose,
  dismiss,
}: {
  onClick: () => void;
  disabled?: boolean;
  /** A saved wallet connection is being restored. */
  checking?: boolean;
  /** The wallet's prompt is open. */
  connecting?: boolean;
  /** Keep the wallet control in the phone header after disconnecting. */
  reconnect?: boolean;
  /** Show the browser's wallets to pick from. */
  choosing?: boolean;
  wallets?: readonly InjectedWallet[];
  choose?: (wallet: InjectedWallet) => void;
  /** The menu closed without a choice. */
  dismiss?: () => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  const open = choosing && wallets.length > 1;
  const close = useRef(dismiss);
  close.current = dismiss;
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) close.current?.();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      close.current?.();
      trigger.current?.focus();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", key);
    root.current
      ?.querySelector<HTMLButtonElement>(".wallet-choice-option")
      ?.focus();
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", key);
    };
  }, [open]);
  const text = connecting
    ? t("Connecting…")
    : checking
      ? t("Checking wallet…")
      : t("Connect wallet");
  // The pill has one width, so a language can give it a shorter label than the button's name.
  const shown = connecting
    ? text
    : checking
      ? t("Checking wallet…", undefined, "header")
      : t("Connect wallet", undefined, "header");
  return (
    <div
      className="connected-wallet"
      data-reconnect={reconnect || undefined}
      ref={root}
    >
      <button
        ref={trigger}
        type="button"
        className="connect-button wallet-pill wallet-pill-connect"
        aria-label={text}
        aria-busy={connecting || undefined}
        aria-haspopup={wallets.length > 1 ? popupType("menu") : undefined}
        aria-expanded={wallets.length > 1 ? open : undefined}
        aria-controls={open ? id : undefined}
        onClick={() => (open ? dismiss?.() : onClick())}
        disabled={disabled || connecting}
      >
        <Wallet size={17} aria-hidden="true" />
        <span>{shown}</span>
      </button>
      {open && (
        <div
          id={id}
          className="connected-wallet-menu wallet-choice-menu"
          role="menu"
          aria-label={t("Choose a wallet")}
        >
          <strong>{t("Choose a wallet")}</strong>
          {wallets.map((wallet) => (
            <button
              key={wallet.id}
              type="button"
              role="menuitem"
              className="wallet-choice-option"
              onClick={() => choose?.(wallet)}
            >
              <Wallet size={17} aria-hidden="true" />
              <span>{wallet.name}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function ConnectedWalletButton({
  wallet,
  chain,
  busy,
  disconnect,
  saved = false,
  networkSwitch,
}: {
  wallet: WalletLink;
  chain: string;
  busy: boolean;
  disconnect: () => Promise<void>;
  /** The app keeps this wallet with the account after a disconnect. */
  saved?: boolean;
  networkSwitch?: WalletNetworkSwitch;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", key);
    };
  }, [open]);
  return (
    <div
      className="connected-wallet connected-wallet-actions"
      ref={root}
      onBlur={(event) => {
        if (
          event.relatedTarget &&
          !event.currentTarget.contains(event.relatedTarget)
        )
          setOpen(false);
      }}
    >
      {networkSwitch && (
        <button
          type="button"
          className="button secondary wallet-network-switch"
          aria-label={networkSwitch.label}
          title={networkSwitch.label}
          disabled={busy || networkSwitch.pending}
          onClick={() => {
            setOpen(false);
            networkSwitch.run();
          }}
        >
          <ArrowRightLeft size={16} aria-hidden="true" />
          <span>{networkSwitch.label}</span>
        </button>
      )}
      {networkSwitch?.message && (
        <p className="wallet-network-message" role="status">
          {networkSwitch.message}
        </p>
      )}
      <button
        ref={trigger}
        className="connect-button wallet-pill"
        aria-label={`${wallet.name} · ${short(wallet.address)}`}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
      >
        <span>{short(wallet.address)}</span>
        <AddressAvatar address={wallet.address} size={28} wallet />
      </button>
      {open && (
        <div
          id={id}
          className="connected-wallet-menu"
          role="region"
          aria-label={t("Connected wallet")}
        >
          <strong>{wallet.name}</strong>
          <p className="wallet-address">{wallet.address}</p>
          {chain && <p className="wallet-chain">{chain}</p>}
          {saved && (
            <p id={id + "-reconnect"} className="wallet-reconnect">
              {t("You can reconnect in Settings → Transparent EOA addresses.")}
            </p>
          )}
          <button
            className="button secondary"
            disabled={busy}
            aria-describedby={saved ? id + "-reconnect" : undefined}
            onClick={() => void disconnect()}
          >
            {t("Disconnect wallet")}
          </button>
        </div>
      )}
    </div>
  );
}
