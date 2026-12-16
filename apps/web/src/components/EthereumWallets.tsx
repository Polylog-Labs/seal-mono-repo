/**
 * The account's Ethereum wallets (ethereum-wallets.ts) where any client shows them: Settings lists
 * them, and each exports its seed phrase or private key to another wallet. The SEAL app makes and
 * imports them (AppWalletPanel.tsx); the website shows those an account file brought.
 */
import { useState } from "react";
import { Check, Copy, Eye, EyeOff, KeyRound } from "lucide-react";
import { AddressAvatar } from "./AddressAvatar";
import { WordDisclosure } from "./account/WordDisclosure";
import { useHideOnBackground } from "./account/use-hide-on-background";
import { CopyButton } from "./CopyButton";
import {
  EOA_LIMIT,
  keptWallets,
  walletLimitReached,
  walletLimitMessage,
  walletExport,
  walletName,
  type EthereumWalletRecord,
} from "../ethereum-wallets";
import { copyText } from "../clipboard";
import { appShell } from "../platform/shell";
import type { Session } from "../types";
import { say, t } from "../../../shared/i18n/core";
import "./app-wallet-panel.css";

/** One wallet's seed phrase and key, blank until shown. */
export function EthereumWalletExport({
  record,
  done,
}: {
  record: EthereumWalletRecord;
  done: () => void;
}) {
  const [shown, setShown] = useState<{
    kind: "phrase" | "key";
    text: string;
    accountNumber?: number;
    copied?: boolean;
  }>();
  const copied = !!shown?.copied;
  const [error, setError] = useState("");
  const phrase = shown?.kind === "phrase" ? shown : undefined;
  const key = shown?.kind === "key" ? shown.text : undefined;
  const offerKey = record.kind !== "key" && !key;

  function hide() {
    setShown(undefined);
    setError("");
  }
  useHideOnBackground(hide);

  function show(kind: "phrase" | "key") {
    hide();
    try {
      const exported = walletExport(record);
      if (kind === "key") setShown({ kind, text: exported.privateKey });
      else if (exported.phrase)
        setShown({
          kind,
          text: exported.phrase,
          accountNumber: exported.accountNumber,
        });
    } catch (failure) {
      setError((failure as Error).message);
    }
  }
  async function copy() {
    if (!shown) return;
    setError("");
    try {
      await copyText(shown.text);
      setShown((current) =>
        current === shown ? { ...shown, copied: true } : current,
      );
    } catch (failure) {
      setError((failure as Error).message);
    }
  }

  return (
    <div className="wallet-export">
      <p className="wallet-export-name">
        <strong>{say(walletName(record))}</strong>
        <span translate="no">{record.address}</span>
      </p>
      {record.kind !== "key" && (
        <WordDisclosure
          wallet
          words={phrase?.text.split(" ")}
          copied={copied}
          onShow={() => show("phrase")}
          onHide={hide}
          onCopy={() => void copy()}
        />
      )}
      {phrase?.accountNumber !== undefined && (
        <p className="field-note">
          {phrase.accountNumber === 1
            ? t(
                "In another wallet, import this seed phrase: this wallet is its first account.",
              )
            : t(
                "In another wallet, import this seed phrase: this wallet is its account {number}.",
                { number: phrase.accountNumber },
              )}
        </p>
      )}
      <div
        className={offerKey ? "wallet-export-key-toggle" : "wallet-export-key"}
      >
        {!offerKey && <span>{t("Private key")}</span>}
        <button
          type="button"
          className={offerKey ? "text-button" : "recovery-words-toggle"}
          aria-expanded={!!key}
          onClick={key ? hide : () => show("key")}
        >
          {key ? (
            <>
              <EyeOff size={16} aria-hidden="true" /> {t("Hide private key")}
            </>
          ) : (
            <>
              <Eye size={16} aria-hidden="true" />{" "}
              {offerKey
                ? t("Show the private key instead")
                : t("Show private key")}
            </>
          )}
        </button>
        {key && (
          <>
            <code translate="no" dir="ltr">
              {key}
            </code>
            <button
              type="button"
              className="recovery-words-toggle"
              onClick={() => void copy()}
            >
              {copied ? (
                <Check size={16} aria-hidden="true" />
              ) : (
                <Copy size={16} aria-hidden="true" />
              )}{" "}
              {copied ? t("Copied") : t("Copy")}
            </button>
          </>
        )}
      </div>
      {copied && (
        <p className="field-note" role="status">
          {t(
            "Copied. Paste it into the other wallet, then copy something else to clear it.",
          )}
        </p>
      )}
      <p className="account-warning" role="note">
        {t(
          "Anyone with this seed phrase or key can take this wallet’s funds. SEAL never asks for them: only paste them into a wallet you trust.",
        )}
      </p>
      {error && (
        <p className="form-error" role="alert">
          {say(error)}
        </p>
      )}
      <button
        type="button"
        className="button primary full-width"
        onClick={done}
      >
        {t("Done")}
      </button>
    </div>
  );
}

const kindLabel = (record: EthereumWalletRecord) =>
  record.kind === "derived"
    ? t("Transparent EOA")
    : record.kind === "phrase"
      ? t("Imported seed phrase")
      : t("Imported private key");

/** Settings' list of the account's wallets, each exportable; nothing while it keeps none. */
export function EthereumWalletsSettings({
  session,
  connection,
  manage,
  connectFor,
}: {
  session: Session | null | undefined;
  connection?: string;
  manage?: () => void;
  /** Only the native app can connect a wallet opened by this account. */
  connectFor: (address: string) => (() => void) | undefined;
}) {
  const [exporting, setExporting] = useState<string>();
  const records = session?.vault.ethereumWallets ?? [];
  const kept = keptWallets(records);
  if (!session || (!appShell && !kept.length)) return null;
  const open = kept.find((record) => record.address === exporting);
  return (
    <section
      className="panel settings-panel ethereum-wallets"
      aria-labelledby="ethereum-wallets"
    >
      <div className="panel-heading">
        <h2 id="ethereum-wallets">
          {t("Transparent EOA addresses")}
          <span className="ethereum-wallets-count" dir="ltr">
            {kept.length} / {EOA_LIMIT}
          </span>
        </h2>
        {appShell && !open && (
          <button
            type="button"
            className="text-button"
            disabled={!manage}
            onClick={manage}
          >
            {kept.length ? t("Manage") : t("Add address")}
          </button>
        )}
      </div>
      <p className="ethereum-wallets-lede">
        {appShell
          ? t(
              "These wallets pay gas and fund deposits. Recovery words alone cannot restore wallets you imported. Keep a current backup.",
            )
          : t(
              "Made or imported in the SEAL app and saved with your account. Export one to use it in another wallet.",
            )}
      </p>
      {appShell && !open && walletLimitReached(records) && (
        <p className="ethereum-wallet-limit">{say(walletLimitMessage())}</p>
      )}
      {open ? (
        <EthereumWalletExport
          key={open.address}
          record={open}
          done={() => setExporting(undefined)}
        />
      ) : (
        <ul className="ethereum-wallet-rows">
          {kept.map((record) => {
            const connect = connectFor(record.address);
            const connected =
              connection?.toLowerCase() === record.address.toLowerCase();
            return (
              <li key={record.address} className="ethereum-wallet-row">
                <AddressAvatar address={record.address} wallet size={36} />
                <div className="ethereum-wallet-text">
                  <div className="ethereum-wallet-title">
                    <strong>{kindLabel(record)}</strong>
                    {record.kind !== "key" && (
                      <span
                        className="ethereum-wallet-kind"
                        translate="no"
                        dir="ltr"
                      >
                        HD/{record.index}
                      </span>
                    )}
                  </div>
                  <code translate="no" title={record.address}>
                    {record.address}
                  </code>
                </div>
                <div className="ethereum-wallet-actions">
                  {appShell &&
                    (connected ? (
                      <span className="app-wallet-connected" role="status">
                        <Check size={16} aria-hidden="true" /> {t("Connected")}
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="button primary small-button"
                        aria-description={say(walletName(record))}
                        disabled={!connect}
                        onClick={connect}
                      >
                        {t("Connect")}
                      </button>
                    ))}
                  <CopyButton
                    text={record.address}
                    label={t("Copy address")}
                    className="button secondary small-button"
                  />
                  <button
                    type="button"
                    className="button secondary small-button"
                    onClick={() => setExporting(record.address)}
                  >
                    <KeyRound size={14} aria-hidden="true" /> {t("Export")}
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
