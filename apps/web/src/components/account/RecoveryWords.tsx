import { useRef, useState } from "react";
import {
  Check,
  ChevronRight,
  Download,
  NotebookPen,
  ShieldAlert,
} from "lucide-react";
import { en, say, t } from "../../../../shared/i18n/core";
import { Rich } from "../../../../shared/i18n/Rich";
import type { Session } from "../../types";
import { paperRecoveryCheck, recoveryPhrase } from "../../private-account";
import { appShell } from "../../platform/shell";
import { copyText } from "../../clipboard";
import { accountError } from "./account-actions";
import { Working } from "./AccountFlowParts";
import { secretInput } from "./PasswordFields";
import { WordDisclosure } from "./WordDisclosure";
import { useHideOnBackground } from "./use-hide-on-background";

/** A download and a handwritten copy protect the same words. Only an explicit
 * reveal mounts them. On the web, neither revealing nor downloading is a check. */
export function RecoveryWordsSteps({
  session,
  disabled,
  download,
  onCopied,
  onBusy,
  done,
  later,
}: {
  session: Session;
  disabled: boolean;
  download: () => void;
  onCopied: () => Promise<void>;
  onBusy: (busy: boolean) => void;
  done: () => void;
  later?: () => void;
}) {
  const [words, setWords] = useState<string[]>();
  const [check, setCheck] = useState<ReturnType<typeof paperRecoveryCheck>>();
  const [answers, setAnswers] = useState<string[]>([]);
  const [saved, setSaved] = useState<"paper" | "copied">();
  const [working, setWorking] = useState("");
  const [error, setError] = useState("");
  const busy = disabled || !!working || session.locked;
  const reveal = useRef(0);
  function hide() {
    reveal.current++;
    setWords(undefined);
    setAnswers([]);
    setError("");
  }
  useHideOnBackground(hide);
  async function act(label: string, action: () => Promise<void>) {
    if (busy) return;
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
      const request = ++reveal.current;
      const phrase = await recoveryPhrase(session);
      if (request === reveal.current && !session.locked && !document.hidden)
        setWords(phrase.split(" "));
    });
  const copy = () =>
    void act(en("Preparing your recovery words…"), async () => {
      if (!words) return;
      await copyText(words.join(" "));
      hide();
      await onCopied();
      setSaved("copied");
    });
  if (saved)
    return (
      <div className="account-step recovery-step">
        <p className="account-success" role="status">
          <Check size={18} aria-hidden="true" />
          {saved === "paper"
            ? t("Recovery words checked. Keep your paper copy somewhere safe.")
            : t(
                "Copied. Paste them somewhere only you can open, then copy something else to clear them.",
              )}
        </p>
        <button
          type="button"
          className="button primary full-width"
          onClick={done}
        >
          {t("Done")}
        </button>
      </div>
    );
  return (
    <div className="account-step recovery-step">
      {check ? (
        <form
          className="account-step recovery-paper-check"
          autoComplete="off"
          onSubmit={(event) => {
            event.preventDefault();
            void act(en("Checking your recovery words…"), async () => {
              await check.verify(session, answers);
              hide();
              setCheck(undefined);
              setSaved("paper");
            });
          }}
        >
          <h3>{t("Check your paper copy")}</h3>
          <p>
            {t(
              "Enter these three words from your paper. SEAL checks them on this device.",
            )}
          </p>
          {check.positions.map((position, index) => (
            <label key={position} className="field">
              <span>{t("Word {number}", { number: position + 1 })}</span>
              <input
                type="password"
                dir="ltr"
                autoComplete="off"
                {...secretInput}
                value={answers[index] ?? ""}
                disabled={busy}
                onChange={({ target }) => {
                  const next = [...answers];
                  next[index] = target.value;
                  setAnswers(next);
                  setError("");
                }}
              />
            </label>
          ))}
          <button
            className="button primary full-width"
            disabled={
              busy || !check.positions.every((_, i) => answers[i]?.trim())
            }
          >
            {t("Check words")}
          </button>
          <button
            type="button"
            className="text-button account-back"
            disabled={busy}
            onClick={() => {
              hide();
              setCheck(undefined);
            }}
          >
            {t("Back to recovery options")}
          </button>
        </form>
      ) : words && !session.locked ? (
        <>
          <h3>{t("Your 24 recovery words")}</h3>
          <p>{t("Write all 24 words on paper in order. Keep them private.")}</p>
          <WordDisclosure
            words={words}
            copied={false}
            disabled={busy}
            onShow={show}
            onHide={hide}
            onCopy={appShell ? copy : undefined}
          />
          <button
            type="button"
            className="button primary full-width"
            disabled={busy}
            onClick={() => {
              hide();
              setCheck(paperRecoveryCheck());
            }}
          >
            {t("I’ve written them down")}
          </button>
        </>
      ) : (
        <>
          <h3>{t("Back up your recovery words")}</h3>
          <p>
            {appShell
              ? t(
                  "Your 24 words restore this account on a new device. Choose one backup method before receiving money.",
                )
              : t(
                  "Your 24 words restore this account on a new device. Choose one method and check your backup before you shield funds.",
                )}
          </p>
          <div className="account-choices">
            <button
              type="button"
              className="account-choice"
              disabled={busy}
              onClick={show}
            >
              <NotebookPen size={22} aria-hidden="true" />
              <span>
                <strong>{t("Show my recovery words")}</strong>
                <small>
                  {t("Write them on paper in private. No download.")}
                </small>
              </span>
              <ChevronRight size={18} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="account-choice"
              disabled={busy}
              onClick={download}
            >
              <Download size={22} aria-hidden="true" />
              <span>
                <strong>{t("Save recovery file (PDF)")}</strong>
                <small>
                  {t("Print the same 24 words or store the PDF offline.")}
                </small>
              </span>
              <ChevronRight size={18} aria-hidden="true" />
            </button>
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
          {appShell && session.vault.recoverySavedAt && later ? (
            <button
              type="button"
              className="button primary full-width"
              disabled={busy}
              onClick={done}
            >
              {t("Done")}
            </button>
          ) : later ? (
            <button
              type="button"
              className="text-button account-back"
              disabled={busy}
              onClick={later}
            >
              {t("Do this later")}
            </button>
          ) : null}
        </>
      )}
      {working && <Working label={working} />}
      {error && (
        <p className="form-error" role="alert">
          {say(error)}
        </p>
      )}
    </div>
  );
}
