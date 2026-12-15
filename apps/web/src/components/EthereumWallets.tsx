/**
 * The account's Ethereum wallets (ethereum-wallets.ts) where any client shows them: Settings lists
 * them, and each exports its seed phrase or private key to another wallet. The SEAL app makes and
 * imports them (AppWalletPanel.tsx); the website shows those an account file brought.
 */
import { useState } from "react";
import { Copy, Eye, EyeOff, Wallet } from "lucide-react";
import {
  keptWallets,
  walletExport,
  walletName,
  type EthereumWalletRecord,
} from "../ethereum-wallets";
import { copyText } from "../clipboard";
import { appShell } from "../platform/shell";
import type { Session } from "../types";
import { say, t } from "../../../shared/i18n/core";
import "./app-wallet-panel.css";

const shortAddress = (address: string) =>
  `${address.slice(0, 6)}…${address.slice(-4)}`;

/** One wallet's seed phrase and key, blank until shown. */
export function EthereumWalletExport({
  record,
  records,
  done,
}: {
  record: EthereumWalletRecord;
  records: EthereumWalletRecord[];
  done: () => void;
}) {
  const [secrets, setSecrets] = useState<ReturnType<typeof walletExport>>();
  const [keyShown, setKeyShown] = useState(record.kind === "key");
  const [copied, setCopied] = useState<"phrase" | "key">();
  const [error, setError] = useState("");
  const words =
    record.kind === "key" ? 0 : (record.phrase?.split(" ").length ?? 12);
  const shown = secrets?.phrase?.split(" ");

  function show() {
    try {
      setSecrets(walletExport(record));
      setError("");
    } catch (failure) {
      setError((failure as Error).message);
    }
  }
  async function copy(what: "phrase" | "key") {
    if (!secrets) return;
    await copyText(what === "phrase" ? secrets.phrase! : secrets.privateKey);
    setCopied(what);
  }

  return (
    <div className="wallet-export">
      <p className="wallet-export-name">
        <strong>{say(walletName(record, records))}</strong>
        <span translate="no">{record.address}</span>
      </p>
      {words > 0 && (
        <div className="recovery-words-panel">
          {shown && (
            <div className="recovery-words-head">
              <span>{t("Seed phrase, {count} words", { count: words })}</span>
              <span className="recovery-words-tools">
                <button
                  type="button"
                  className="recovery-words-toggle"
                  onClick={() => void copy("phrase")}
                >
                  <Copy size={12} aria-hidden="true" /> {t("Copy")}
                </button>
                <button
                  type="button"
                  className="recovery-words-toggle"
                  onClick={() => {
                    setSecrets(undefined);
                    setCopied(undefined);
                  }}
                >
                  <EyeOff size={12} aria-hidden="true" /> {t("Hide")}
                </button>
              </span>
            </div>
          )}
          <ol
            className={`recovery-words${shown ? "" : " concealed"}`}
            style={{
              gridTemplateRows: `repeat(${Math.ceil(words / 3)}, auto)`,
            }}
            translate="no"
            dir="ltr"
            aria-hidden={!shown}
          >
            {Array.from({ length: words }, (_, index) => (
              <li key={index}>
                <span className="recovery-word-number">{index + 1}</span>
                <span className="recovery-word">
                  {shown?.[index] ?? "•".repeat(5)}
                </span>
              </li>
            ))}
          </ol>
          {!shown && (
            <div className="recovery-words-cover">
              <button
                type="button"
                className="button secondary small-button"
                onClick={show}
              >
                <Eye size={14} aria-hidden="true" /> {t("Show seed phrase")}
              </button>
              <span>{t("Make sure no one can see your screen.")}</span>
            </div>
          )}
        </div>
      )}
      {secrets?.accountNumber !== undefined && (
        <p className="field-note">
          {secrets.accountNumber === 1
            ? t(
                "In another wallet, import this seed phrase: this wallet is its first account.",
              )
            : t(
                "In another wallet, import this seed phrase: this wallet is its account {number}.",
                { number: secrets.accountNumber },
              )}
        </p>
      )}
      {words > 0 && !keyShown ? (
        <button
          type="button"
          className="text-button wallet-export-key-toggle"
          onClick={() => setKeyShown(true)}
        >
          {t("Show the private key instead")}
        </button>
      ) : (
        <div className="wallet-export-key">
          <span>{t("Private key")}</span>
          {secrets ? (
            <>
              <code translate="no">{secrets.privateKey}</code>
              <button
                type="button"
                className="recovery-words-toggle"
                onClick={() => void copy("key")}
              >
                <Copy size={12} aria-hidden="true" /> {t("Copy")}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="button secondary small-button"
              onClick={show}
            >
              <Eye size={14} aria-hidden="true" /> {t("Show private key")}
            </button>
          )}
        </div>
      )}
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

/** Settings' list of the account's wallets, each exportable; nothing while it keeps none. */
export function EthereumWalletsSettings({
  session,
}: {
  session: Session | null | undefined;
}) {
  const [exporting, setExporting] = useState<string>();
  const records = session?.vault.ethereumWallets ?? [];
  const kept = keptWallets(records);
  if (!session || !kept.length) return null;
  const open = kept.find((record) => record.address === exporting);
  return (
    <section
      className="panel settings-panel"
      aria-labelledby="ethereum-wallets"
    >
      <div className="panel-heading">
        <h2 id="ethereum-wallets">{t("Ethereum wallets")}</h2>
      </div>
      <p>
        {appShell
          ? t(
              "Your account’s wallets pay gas and fund deposits. They are saved with your account: the account file and your recovery words bring them back.",
            )
          : t(
              "Wallets saved with your account in the SEAL app. Export one to use it in another wallet.",
            )}
      </p>
      {open ? (
        <EthereumWalletExport
          record={open}
          records={records}
          done={() => setExporting(undefined)}
        />
      ) : (
        <ul className="app-wallet-list">
          {kept.map((record) => (
            <li key={record.address}>
              <Wallet size={20} aria-hidden="true" />
              <span className="app-wallet-name">
                <strong>{say(walletName(record, records))}</strong>
                <small translate="no">{shortAddress(record.address)}</small>
              </span>
              <span className="app-wallet-actions">
                <button
                  type="button"
                  className="button secondary small-button"
                  onClick={() => setExporting(record.address)}
                >
                  {t("Export")}
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
