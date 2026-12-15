/**
 * The SEAL app's recovery step: the 24 words on screen, written down, then four of them typed
 * back. The app keeps the account itself (account-folder-backup.ts), so there is no file to
 * download; the words are what restores it on another device, and the first deposit still waits
 * for this check (account-root.ts `depositGate`).
 */
import { useEffect, useMemo, useState } from "react";
import { Check, NotebookPen, ShieldAlert } from "lucide-react";
import type { Session } from "../../types";
import { recoveryPhrase, verifyRecoveryWords } from "../../private-account";
import { recordRecoverySaved } from "./CreateAccountFlow";
import { accountError } from "./account-actions";
import { secretInput } from "./PasswordFields";
import { Working } from "./AccountFlowParts";
import { en, say, t } from "../../../../shared/i18n/core";
import { Rich } from "../../../../shared/i18n/Rich";

/** How many words the check asks for. */
const CHECKED = 4;

/** `count` distinct positions of 24, in order. */
function positions(count: number) {
  const picked = new Set<number>();
  const random = new Uint32Array(1);
  while (picked.size < count) {
    crypto.getRandomValues(random);
    picked.add(random[0] % 24);
  }
  return [...picked].sort((a, b) => a - b);
}

export function RecoveryWordsSteps({
  session,
  onBusy,
  done,
  later,
  start = 0,
}: {
  session: Session;
  onBusy: (busy: boolean) => void;
  done: () => void;
  later?: () => void;
  start?: 0 | 1;
}) {
  /** 0: write them down; 1: type some back; 2: checked. */
  const [step, setStep] = useState<0 | 1 | 2>(start);
  const [words, setWords] = useState<string[]>();
  const [working, setWorking] = useState("");
  const [error, setError] = useState("");
  const asked = useMemo(() => positions(CHECKED), []);
  const [typed, setTyped] = useState<string[]>(() => asked.map(() => ""));
  // The words leave memory when this step does.
  useEffect(() => () => setWords(undefined), []);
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
  const skip = later && (
    <button
      type="button"
      className="button secondary full-width"
      disabled={!!working}
      onClick={later}
    >
      {t("Do this later")}
    </button>
  );
  return (
    <>
      {step === 0 && (
        <div className="account-step">
          <span className="account-step-icon">
            <NotebookPen size={22} />
          </span>
          <h3>{t("Write down your 24 recovery words")}</h3>
          <p>
            {t(
              "This app keeps your account on this device. Your recovery words restore it anywhere else, so write them down before receiving money. You’ll check them before your first deposit.",
            )}
          </p>
          <p className="account-warning" role="note">
            <ShieldAlert size={16} aria-hidden="true" />
            <span>
              <Rich
                text="<strong>Anyone with these words controls your funds.</strong> Write them on paper and keep it somewhere safe. Never photograph them, type them into another app or share them."
                tags={{ strong: (text) => <strong>{text}</strong> }}
              />
            </span>
          </p>
          {words ? (
            <>
              <ol className="recovery-words" translate="no" dir="ltr">
                {words.map((word, index) => (
                  <li key={index}>{word}</li>
                ))}
              </ol>
              <button
                type="button"
                className="button primary full-width"
                disabled={!!working}
                onClick={() =>
                  void act(en("Saving…"), async () => {
                    await recordRecoverySaved(session, Date.now());
                    setWords(undefined);
                    setStep(1);
                  })
                }
              >
                {t("I wrote them down")}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="button primary full-width"
              disabled={!!working || session.locked}
              onClick={() =>
                void act(en("Preparing your recovery words…"), async () =>
                  setWords((await recoveryPhrase(session)).split(" ")),
                )
              }
            >
              {t("Show my recovery words")}
            </button>
          )}
          {skip}
        </div>
      )}
      {step === 1 && (
        <form
          className="account-step recovery-check"
          onSubmit={(event) => {
            event.preventDefault();
            void act(en("Checking your recovery words…"), async () => {
              await verifyRecoveryWords(
                session,
                asked.map((index, at) => ({ index, word: typed[at] })),
              );
              setTyped(asked.map(() => ""));
              setStep(2);
            });
          }}
        >
          <span className="account-step-icon">
            <NotebookPen size={22} />
          </span>
          <h3>{t("Check your recovery words")}</h3>
          <p>{t("From the words you wrote down, type these ones.")}</p>
          {asked.map((index, at) => (
            <label className="field" key={index}>
              <span>{t("Word {number}", { number: index + 1 })}</span>
              <input
                value={typed[at]}
                onChange={(event) => {
                  const next = [...typed];
                  next[at] = event.target.value;
                  setTyped(next);
                  setError("");
                }}
                disabled={!!working}
                autoComplete="off"
                dir="ltr"
                {...secretInput}
              />
            </label>
          ))}
          <button
            className="button primary full-width"
            disabled={!!working || typed.some((word) => !word.trim())}
          >
            {t("Check")}
          </button>
          <button
            type="button"
            className="text-button account-back"
            disabled={!!working}
            onClick={() => {
              setError("");
              setStep(0);
            }}
          >
            {t("Show the words again")}
          </button>
          {skip}
        </form>
      )}
      {step === 2 && (
        <div className="account-step">
          <span className="account-step-icon">
            <Check size={22} />
          </span>
          <h3>{t("Recovery words checked")}</h3>
          <p>
            {t(
              "Keep the paper somewhere safe. With it, you can restore this account on any device, even if this one is lost.",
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
      )}
      {working && <Working label={working} />}
      {error && (
        <p className="form-error" role="alert">
          {say(error)}
        </p>
      )}
    </>
  );
}
