import { LockKeyhole, X } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { en, say, t } from "../../../shared/i18n/core";
import { normalizeRootPhrase, readRecoveryFile } from "../account-root";
import {
  FilePicker,
  RECOVERY_FILE_HINT,
  RECOVERY_FILE_TYPES,
} from "../components/account/AccountFlowParts";
import { SecretField } from "../components/account/PasswordFields";
import {
  readChosenFile,
  readRecoveryBytes,
} from "../components/account/account-actions";
import { loadHelpers } from "../stark-prover";
import type { Config } from "../types";
import { openMaker, type Maker } from "./account";
import {
  readFeeLedger,
  WrongDeployment,
  WrongExecutor,
  type FeeLedger,
} from "./fees";
import type { History } from "./history";
import "../components/account/account-dock.css";

export function Dialog({
  title,
  close,
  children,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className="maker-dialog"
      aria-labelledby={id}
      onCancel={close}
    >
      <header>
        <h2 id={id}>{title}</h2>
        <button
          type="button"
          className="icon-button"
          aria-label={t("Close dialog")}
          onClick={close}
        >
          <X size={20} />
        </button>
      </header>
      {children}
    </dialog>
  );
}

export function ImportDialog({
  config,
  history,
  loading,
  failed,
  source,
  close,
}: {
  config: Config;
  history: History;
  loading: boolean;
  failed: boolean;
  source:
    | { kind: "account"; open: (maker: Maker) => void }
    | { kind: "fees"; executor: string; open: (ledger: FeeLedger) => void };
  close: () => void;
}) {
  const account = source.kind === "account";
  const [file, setFile] = useState<File>();
  const [recovery, setRecovery] = useState<File>();
  const [typing, setTyping] = useState(false);
  const [words, setWords] = useState("");
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

  async function read() {
    if (working || !file || loading || failed) return;
    setError("");
    setWorking(true);
    setWords("");
    try {
      const text = await readChosenFile(file);
      if (source.kind === "account") {
        const phrase = typing
          ? normalizeRootPhrase(words)
          : await readRecoveryFile(await readRecoveryBytes(recovery));
        const result = await openMaker(config, history, text, phrase);
        if (active.current) source.open(result);
      } else {
        const ledger = readFeeLedger(
          text,
          config.sealPool!,
          source.executor,
          await loadHelpers(),
        );
        if (active.current) source.open(ledger);
      }
      if (active.current) close();
    } catch (failure) {
      if (!active.current) return;
      setWorking(false);
      setError(
        failure instanceof WrongDeployment
          ? en("This export belongs to a different network or pool.")
          : failure instanceof WrongExecutor
            ? en(
                "This fee export belongs to another executor. Change the relayer or choose a different file.",
              )
            : account
              ? en(
                  "Couldn’t open this account. Check the SEAL export and its 24 recovery words.",
                )
              : en(
                  "Couldn’t read these fee notes. Create a fresh export with the latest relayer.",
                ),
      );
    }
  }

  const title = account ? t("Import maker account") : t("Import fee notes");
  return (
    <Dialog title={title} close={close}>
      <p>
        {account
          ? t(
              "Export the maker account from the SEAL CLI. Keep the wallet database and signing key on the maker host.",
            )
          : t(
              "Run this on the relayer host. Keep the export private. It contains the openings of your fee notes.",
            )}
      </p>
      <code>
        {account
          ? "seal --config deployment.json --db wallet.json --key-file account.key account export maker-account.json"
          : "seal-intent-service --env .env export-fees fees.json"}
      </code>
      <FilePicker
        label={account ? t("SEAL account file") : t("Fee export")}
        file={file}
        onChange={setFile}
        disabled={working}
      />
      {account && (
        <>
          <p>
            {t(
              "Open the file with the maker’s 24 recovery words. Anyone with these words can spend funds.",
            )}
          </p>
          {typing ? (
            <SecretField
              label={t("Your 24 recovery words, in order")}
              show={t("Show recovery words")}
              hide={t("Hide recovery words")}
              value={words}
              onChange={setWords}
              autoComplete="off"
              disabled={working}
              onNext={() => void read()}
            />
          ) : (
            <FilePicker
              label={t("Your recovery file")}
              file={recovery}
              accept={RECOVERY_FILE_TYPES}
              hint={RECOVERY_FILE_HINT}
              onChange={setRecovery}
              disabled={working}
            />
          )}
          <button
            className="text-button"
            type="button"
            disabled={working}
            onClick={() => {
              setTyping(!typing);
              setWords("");
              setRecovery(undefined);
              setError("");
            }}
          >
            {typing
              ? t("Use my recovery file instead")
              : t("Type the words instead")}
          </button>
        </>
      )}
      <p className="maker-local">
        <LockKeyhole size={16} />
        {t(
          "Read only in this tab. Nothing is uploaded or saved to your wallet.",
        )}
      </p>
      {failed && (
        <p role="alert">
          {t(
            "Pool history could not be updated. Check the network and refresh.",
          )}
        </p>
      )}
      {error && <p role="alert">{say(error)}</p>}
      <button
        type="button"
        className="button primary"
        onClick={() => void read()}
        disabled={
          working ||
          loading ||
          failed ||
          !file ||
          (account && !(typing ? words.trim() : recovery))
        }
      >
        {loading ? t("Syncing pool history…") : working ? t("Reading…") : title}
      </button>
    </Dialog>
  );
}
