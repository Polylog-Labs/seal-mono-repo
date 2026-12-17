/**
 * "Connect wallet" in the SEAL app (app-wallet.ts): the account's own wallets (ethereum-wallets.ts).
 * Make one (a seed phrase of its own, from the recovery words by BIP-85), import a seed phrase or
 * a private key, export one, then connect it, as an extension wallet connects on the website.
 * Loaded only in the app build (PositionApp.tsx).
 */
import { useEffect, useState } from "react";
import {
  Check,
  ChevronRight,
  Download,
  FileKey2,
  KeyRound,
  Sparkles,
  Trash2,
  Wallet,
} from "lucide-react";
import { Modal } from "./Modal";
import { SecretField, secretInput } from "./account/PasswordFields";
import { openWallet, saveWallets, type AppWallet } from "../app-wallet";
import {
  derivedWallet,
  importedKey,
  importedPhrase,
  nextDerivedIndex,
  walletLimitReached,
  walletLimitMessage,
  walletFromKey,
  walletFromPhrase,
  withWallet,
  withoutWallet,
  type EthereumWalletRecord,
} from "../ethereum-wallets";
import { EthereumWalletExport } from "./EthereumWallets";
import { recoveryPhrase } from "../private-account";
import { accountRpc } from "../rpc";
import type { Config, Session } from "../types";
import { en, say, t } from "../../../shared/i18n/core";
import "./app-wallet-panel.css";

type Mode = "list" | "phrase" | "key" | { export: string };

const shortAddress = (address: string) =>
  `${address.slice(0, 6)}…${address.slice(-4)}`;

/** The address a phrase or key opens, read while the person types (a phrase takes a moment). */
function usePreview(read: () => string, inputs: unknown[], delay: number) {
  const [preview, setPreview] = useState<{ address?: string; error?: string }>(
    {},
  );
  useEffect(() => {
    setPreview({});
    const timer = setTimeout(() => {
      try {
        const address = read();
        setPreview(address ? { address } : {});
      } catch (error) {
        setPreview({ error: (error as Error).message });
      }
    }, delay);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, inputs);
  return preview;
}

export default function AppWalletPanel({
  config,
  session,
  hasAccount,
  wallets,
  connectedId,
  onAdded,
  onConnect,
  onRemoved,
  openAccount,
  close,
}: {
  config: Config;
  /** The open account, unlocked; its wallets need it. */
  session: Session | undefined;
  hasAccount: boolean;
  wallets: AppWallet[];
  connectedId?: string;
  onAdded: (wallet: AppWallet) => void;
  onConnect: (wallet: AppWallet) => void;
  onRemoved: (wallet: AppWallet) => void;
  openAccount: () => void;
  close: () => void;
}) {
  const [mode, setMode] = useState<Mode>("list");
  const [phrase, setPhrase] = useState("");
  const [number, setNumber] = useState("1");
  const [key, setKey] = useState("");
  const [removing, setRemoving] = useState<string>();
  const [working, setWorking] = useState("");
  const [error, setError] = useState("");
  const index = Number(number) - 1;
  const phrasePreview = usePreview(
    () =>
      phrase.trim().split(/\s+/).length >= 12
        ? walletFromPhrase(phrase, index).address
        : "",
    [phrase, index],
    350,
  );
  const keyPreview = usePreview(
    () => (key.trim() ? walletFromKey(key).address : ""),
    [key],
    0,
  );
  const records = session?.vault.ethereumWallets ?? [];
  const full = walletLimitReached(records);

  async function add(
    make: () => Promise<EthereumWalletRecord>,
    label: string,
  ): Promise<void> {
    if (!session || working) return;
    if (walletLimitReached(session.vault.ethereumWallets))
      return setError(walletLimitMessage());
    setWorking(label);
    setError("");
    try {
      // A moment for the status to show: deriving a wallet holds the page briefly.
      await new Promise((resolve) => setTimeout(resolve, 30));
      const record = await make();
      const updated = withWallet(session.vault.ethereumWallets, record);
      await saveWallets(session, updated);
      setPhrase("");
      setKey("");
      setMode("list");
      onAdded(
        openWallet(
          record,
          config.chainId,
          () => accountRpc(config),
          config.tokens,
        ),
      );
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setWorking("");
    }
  }
  async function remove(wallet: AppWallet) {
    if (!session || working) return;
    setWorking(en("Removing address…"));
    setError("");
    try {
      await saveWallets(
        session,
        withoutWallet(session.vault.ethereumWallets, wallet.address),
      );
      setRemoving(undefined);
      onRemoved(wallet);
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setWorking("");
    }
  }
  const exporting =
    typeof mode === "object"
      ? records.find(
          (record) =>
            record.address === mode.export && record.removedAt === undefined,
        )
      : undefined;

  const back = (
    <button
      type="button"
      className="text-button"
      disabled={!!working}
      onClick={() => {
        setMode("list");
        setError("");
      }}
    >
      {t("Back")}
    </button>
  );

  return (
    <Modal
      title={t("Connect wallet")}
      subtitle={t(
        "Transparent EOA addresses pay gas and fund deposits. You can keep up to three per account.",
      )}
      close={close}
      compact
      className="wallet-modal app-wallet-panel"
    >
      {!session ? (
        <div className="app-wallet-locked">
          <p>
            {hasAccount
              ? t("Unlock your account to use its wallets.")
              : t(
                  "Create your SEAL account first. The app keeps its wallets encrypted with it.",
                )}
          </p>
          <button
            type="button"
            className="button primary full-width"
            onClick={openAccount}
          >
            {hasAccount ? t("Unlock") : t("Create account")}
          </button>
        </div>
      ) : mode === "list" ? (
        <>
          {wallets.length > 0 && (
            <ul className="app-wallet-list">
              {wallets.map((wallet) => {
                const connected = wallet.injected.id === connectedId;
                return (
                  <li key={wallet.address}>
                    <Wallet size={20} aria-hidden="true" />
                    <span className="app-wallet-name">
                      <strong>{say(wallet.injected.name)}</strong>
                      <small translate="no">
                        {shortAddress(wallet.address)}
                      </small>
                    </span>
                    {removing === wallet.address ? (
                      <span className="app-wallet-remove">
                        <button
                          type="button"
                          className="button secondary small-button"
                          onClick={() => setRemoving(undefined)}
                        >
                          {t("Keep")}
                        </button>
                        <button
                          type="button"
                          className="button danger small-button"
                          onClick={() => void remove(wallet)}
                        >
                          {t("Remove")}
                        </button>
                      </span>
                    ) : (
                      <span className="app-wallet-actions">
                        {connected ? (
                          <span className="app-wallet-connected">
                            <Check size={14} aria-hidden="true" />{" "}
                            {t("Connected")}
                          </span>
                        ) : (
                          <button
                            type="button"
                            className="button secondary small-button"
                            onClick={() => onConnect(wallet)}
                          >
                            {t("Connect")}
                          </button>
                        )}
                        <button
                          type="button"
                          className="icon-button"
                          aria-label={t("Export {name}", {
                            name: say(wallet.injected.name),
                          })}
                          title={t("Export")}
                          onClick={() => {
                            setMode({ export: wallet.address });
                            setError("");
                          }}
                        >
                          <Download size={16} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          className="icon-button"
                          title={t("Remove")}
                          aria-label={t("Remove {name}", {
                            name: say(wallet.injected.name),
                          })}
                          onClick={() => setRemoving(wallet.address)}
                        >
                          <Trash2 size={16} aria-hidden="true" />
                        </button>
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {removing && (
            <p className="field-note" role="note">
              {wallets.find((wallet) => wallet.address === removing)?.record
                .kind === "derived"
                ? t(
                    "Its funds stay at its address. Export its seed phrase first to use it elsewhere; account files saved before now still hold it.",
                  )
                : t(
                    "Its funds stay at its address. To use it again, you need its seed phrase or private key; account files saved before now still hold it.",
                  )}
            </p>
          )}
          {full
            ? !removing && (
                <p className="field-note" role="status">
                  {say(walletLimitMessage())}
                </p>
              )
            : !removing && (
                <div className="wallet-options">
                  <button
                    type="button"
                    className="wallet-option"
                    disabled={!!working}
                    onClick={() =>
                      void add(
                        async () =>
                          derivedWallet(
                            await recoveryPhrase(session),
                            nextDerivedIndex(session.vault.ethereumWallets),
                          ),
                        en("Making your wallet…"),
                      )
                    }
                  >
                    <Sparkles size={23} aria-hidden="true" />
                    <span>
                      <strong>{t("Create a transparent EOA")}</strong>
                      <small>
                        {t(
                          "With a seed phrase of its own that you can export. Your recovery words bring it back too.",
                        )}
                      </small>
                    </span>
                    <ChevronRight size={18} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="wallet-option"
                    disabled={!!working}
                    onClick={() => {
                      setMode("phrase");
                      setError("");
                    }}
                  >
                    <FileKey2 size={23} aria-hidden="true" />
                    <span>
                      <strong>{t("Import a seed phrase")}</strong>
                      <small>
                        {t("12 to 24 words, from MetaMask or another wallet.")}
                      </small>
                    </span>
                    <ChevronRight size={18} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="wallet-option"
                    disabled={!!working}
                    onClick={() => {
                      setMode("key");
                      setError("");
                    }}
                  >
                    <KeyRound size={23} aria-hidden="true" />
                    <span>
                      <strong>{t("Import a private key")}</strong>
                      <small>
                        {t("One account’s key, 64 hexadecimal characters.")}
                      </small>
                    </span>
                    <ChevronRight size={18} aria-hidden="true" />
                  </button>
                </div>
              )}
        </>
      ) : exporting ? (
        <EthereumWalletExport
          key={exporting.address}
          record={exporting}
          done={() => setMode("list")}
        />
      ) : mode === "phrase" ? (
        <form
          className="app-wallet-form"
          onSubmit={(event) => {
            event.preventDefault();
            void add(
              async () => importedPhrase(phrase, index),
              en("Importing your wallet…"),
            );
          }}
        >
          <label>
            <span>{t("Seed phrase")}</span>
            <textarea
              rows={3}
              value={phrase}
              onChange={(event) => setPhrase(event.target.value)}
              disabled={!!working}
              autoComplete="off"
              autoFocus
              dir="ltr"
              {...secretInput}
            />
          </label>
          <label className="app-wallet-number">
            <span>{t("Account number")}</span>
            <input
              type="number"
              min={1}
              step={1}
              inputMode="numeric"
              value={number}
              onChange={(event) => setNumber(event.target.value)}
              disabled={!!working}
            />
          </label>
          <p className="field-note">
            {t("MetaMask’s Account 2 is number 2. Check the address below.")}
          </p>
          {phrasePreview.address && (
            <p className="app-wallet-preview" translate="no">
              {phrasePreview.address}
            </p>
          )}
          {phrasePreview.error && (
            <p className="form-error">{say(phrasePreview.error)}</p>
          )}
          <button
            className="button primary full-width"
            disabled={!phrasePreview.address || !!working}
          >
            {t("Import wallet")}
          </button>
          {back}
        </form>
      ) : (
        <form
          className="app-wallet-form"
          onSubmit={(event) => {
            event.preventDefault();
            void add(
              async () => importedKey(key),
              en("Importing your wallet…"),
            );
          }}
        >
          <SecretField
            label={t("Private key")}
            show={t("Show private key")}
            hide={t("Hide private key")}
            value={key}
            onChange={setKey}
            autoComplete="off"
            disabled={!!working}
            autoFocus
          />
          {keyPreview.address && (
            <p className="app-wallet-preview" translate="no">
              {keyPreview.address}
            </p>
          )}
          {keyPreview.error && (
            <p className="form-error">{say(keyPreview.error)}</p>
          )}
          <button
            className="button primary full-width"
            disabled={!keyPreview.address || !!working}
          >
            {t("Import wallet")}
          </button>
          {back}
        </form>
      )}
      {working && (
        <p role="status" className="wallet-connection-status">
          {say(working)}
        </p>
      )}
      {error && (
        <p className="form-error" role="alert">
          {say(error)}
        </p>
      )}
      {session && !exporting && (
        <p className="fine-print">
          {t(
            "Your account file and backups store your wallets encrypted. To restore an imported wallet, keep an up-to-date backup and your recovery words, or keep the original seed phrase or private key.",
          )}
        </p>
      )}
    </Modal>
  );
}
