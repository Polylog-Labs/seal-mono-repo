/**
 * The SEAL app's recovery step. The app keeps the account itself (account-folder-backup.ts), so
 * nothing has to be downloaded and nothing is checked: the 24 words show on screen, to copy or
 * write down, and the recovery PDF is one tap away. It is the website's own file, so it restores
 * the account on the website or in the app. Saving the PDF or copying the words records
 * `recoverySavedAt`, which ends the reminders (account-root.ts `recoveryKept`); the app never
 * holds a deposit back for it.
 */
import { useEffect, useState } from "react";
import {
  Check,
  Copy,
  Download,
  Eye,
  EyeOff,
  NotebookPen,
  ShieldAlert,
} from "lucide-react";
import type { Config, Session } from "../../types";
import { recoveryPhrase } from "../../private-account";
import { copyText } from "../../clipboard";
import { downloadRecoveryFile, recordRecoverySaved } from "./CreateAccountFlow";
import { accountError } from "./account-actions";
import { Working } from "./AccountFlowParts";
import { en, say, t } from "../../../../shared/i18n/core";
import { Rich } from "../../../../shared/i18n/Rich";

/** The 24 words as numbered tiles, down three columns; blank until shown. */
function WordGrid({ words }: { words?: string[] }) {
  return (
    <ol
      className={`recovery-words${words ? "" : " concealed"}`}
      translate="no"
      dir="ltr"
      aria-hidden={!words}
    >
      {Array.from({ length: 24 }, (_, index) => (
        <li key={index}>
          <span className="recovery-word-number">{index + 1}</span>
          <span className="recovery-word">
            {words?.[index] ?? "•".repeat(5)}
          </span>
        </li>
      ))}
    </ol>
  );
}

export function RecoveryWordsSteps({
  config,
  session,
  onBusy,
  done,
  later,
}: {
  config: Config;
  session: Session;
  onBusy: (busy: boolean) => void;
  done: () => void;
  later?: () => void;
}) {
  const [words, setWords] = useState<string[]>();
  // Either system sheet can rename the file. Only record that the export completed.
  const [pdf, setPdf] = useState(false);
  const [copied, setCopied] = useState(false);
  const [working, setWorking] = useState("");
  const [error, setError] = useState("");
  const kept = pdf || copied || !!session.vault.recoverySavedAt;
  useEffect(() => {
    const hide = () => {
      if (document.hidden) setWords(undefined);
    };
    document.addEventListener("visibilitychange", hide);
    return () => document.removeEventListener("visibilitychange", hide);
  }, []);
  async function act(label: string, action: () => Promise<void>) {
    if (working || session.locked) return;
    setWorking(label);
    setError("");
    onBusy(true);
    try {
      await action();
    } catch (failure) {
      setError(accountError(failure));
    } finally {
      setWorking("");
      onBusy(false);
    }
  }
  const show = () =>
    void act(en("Preparing your recovery words…"), async () => {
      const phrase = await recoveryPhrase(session);
      if (!session.locked && !document.hidden) setWords(phrase.split(" "));
    });
  const savePdf = () =>
    void act(en("Preparing your recovery file…"), async () => {
      const { savedAt } = await downloadRecoveryFile(session, config);
      await recordRecoverySaved(session, savedAt);
      setPdf(true);
    });
  // Straight from the tap, with the words already on screen: WebKit allows a clipboard write
  // only while the tap is fresh.
  const copy = async () => {
    if (!words) return;
    setError("");
    try {
      await copyText(words.join(" "));
      await recordRecoverySaved(session, Date.now());
      setCopied(true);
    } catch (failure) {
      setError(accountError(failure));
    }
  };
  const note = (pdf || copied) && (
    <p className="recovery-pdf-note" role="status">
      <Check size={14} aria-hidden="true" />
      <span>
        {pdf
          ? t("Export complete. Keep your recovery file offline.")
          : t(
              "Copied. Paste them somewhere only you can open, then copy something else to clear them.",
            )}
      </span>
    </p>
  );
  return (
    <div className="account-step recovery-words-step">
      <span className="account-step-icon">
        <NotebookPen size={22} />
      </span>
      <h3>{t("Your 24 recovery words")}</h3>
      <p>
        {t(
          "They restore this account on any device, in the app or on the website. Save them as a PDF, or copy them somewhere safe.",
        )}
      </p>
      <div className="recovery-words-panel">
        {words && (
          <div className="recovery-words-head">
            <span>{t("In order, down each column")}</span>
            <span className="recovery-words-tools">
              <button
                type="button"
                className="recovery-words-toggle"
                onClick={() => void copy()}
              >
                {copied ? (
                  <Check size={14} aria-hidden="true" />
                ) : (
                  <Copy size={14} aria-hidden="true" />
                )}{" "}
                {copied ? t("Copied") : t("Copy")}
              </button>
              <button
                type="button"
                className="recovery-words-toggle"
                onClick={() => setWords(undefined)}
              >
                <EyeOff size={14} aria-hidden="true" /> {t("Hide")}
              </button>
            </span>
          </div>
        )}
        <WordGrid words={words} />
        {!words && (
          <div className="recovery-words-cover">
            <button
              type="button"
              className="button secondary small-button"
              disabled={!!working || session.locked}
              onClick={show}
            >
              <Eye size={15} aria-hidden="true" /> {t("Show my recovery words")}
            </button>
            <span>{t("Make sure nobody can see your screen.")}</span>
          </div>
        )}
      </div>
      <p className="account-warning" role="note">
        <ShieldAlert size={16} aria-hidden="true" />
        <span>
          <Rich
            text="<strong>Anyone with these words, or the PDF, controls your funds.</strong> Keep them offline, on paper or a printout. Never photograph them, upload the PDF or share either."
            tags={{ strong: (text) => <strong>{text}</strong> }}
          />
        </span>
      </p>
      <p className="field-note">
        {t(
          "This app keeps encrypted copies on this device. To back up with relayers, turn on Automatic backup in Settings.",
        )}
      </p>
      {note}
      <div className="recovery-actions">
        {kept && (
          <button
            type="button"
            className="button primary full-width"
            disabled={!!working}
            onClick={done}
          >
            {t("Done")}
          </button>
        )}
        <button
          type="button"
          className={`button ${kept ? "secondary" : "primary"} full-width`}
          disabled={!!working || session.locked}
          onClick={savePdf}
        >
          <Download size={16} aria-hidden="true" />{" "}
          {pdf ? t("Save the PDF again") : t("Save recovery file (PDF)")}
        </button>
        {!kept && (
          <button
            type="button"
            className="text-button recovery-later"
            disabled={!!working}
            onClick={later ?? done}
          >
            {t("Do this later")}
          </button>
        )}
      </div>
      {working && <Working label={working} />}
      {error && (
        <p className="form-error" role="alert">
          {say(error)}
        </p>
      )}
    </div>
  );
}
