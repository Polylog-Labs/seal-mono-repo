/**
 * The SEAL app's recovery step. The app keeps the account itself (account-folder-backup.ts), so
 * nothing has to be downloaded: the 24 words show on screen to be written down. The recovery
 * PDF is still one tap away: the same file the website makes, which restores the account on the
 * website or in the app. The check before the first deposit (account-root.ts `depositGate`) takes
 * four of the words, or the PDF's setup code once the PDF is saved.
 */
import { useEffect, useMemo, useState } from "react";
import {
  Check,
  Download,
  Eye,
  EyeOff,
  NotebookPen,
  ShieldAlert,
} from "lucide-react";
import type { Config, Session } from "../../types";
import {
  recoveryPhrase,
  verifyRecoveryCode,
  verifyRecoveryWords,
} from "../../private-account";
import { downloadRecoveryFile, recordRecoverySaved } from "./CreateAccountFlow";
import { accountError } from "./account-actions";
import { secretInput } from "./PasswordFields";
import { Working } from "./AccountFlowParts";
import { en, say, t } from "../../../../shared/i18n/core";
import { Rich } from "../../../../shared/i18n/Rich";

/** How many words the check asks for. */
const CHECKED = 4;
const PHONE = /iPhone|iPad|iPod/;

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
  start = 0,
}: {
  config: Config;
  session: Session;
  onBusy: (busy: boolean) => void;
  done: () => void;
  later?: () => void;
  start?: 0 | 1;
}) {
  /** 0: write them down; 1: check; 2: checked. */
  const [step, setStep] = useState<0 | 1 | 2>(start);
  const [words, setWords] = useState<string[]>();
  /** Shown once: "I wrote them down" asks for that first (or a saved PDF). */
  const [seen, setSeen] = useState(false);
  /** The PDF saved in this step: where it went, and the setup code check it allows. */
  const [pdf, setPdf] = useState<string>();
  const [method, setMethod] = useState<"words" | "code">("words");
  const [code, setCode] = useState("");
  const [working, setWorking] = useState("");
  const [error, setError] = useState("");
  const asked = useMemo(() => positions(CHECKED), []);
  const [typed, setTyped] = useState<string[]>(() => asked.map(() => ""));
  // The words leave the screen and memory with this step.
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
  const show = () =>
    void act(en("Preparing your recovery words…"), async () => {
      setWords((await recoveryPhrase(session)).split(" "));
      setSeen(true);
    });
  const savePdf = () =>
    void act(en("Preparing your recovery file…"), async () => {
      const { filename, savedAt } = await downloadRecoveryFile(session, config);
      await recordRecoverySaved(session, savedAt);
      setPdf(filename);
    });
  const skip = later && (
    <button
      type="button"
      className="text-button recovery-later"
      disabled={!!working}
      onClick={later}
    >
      {t("Do this later")}
    </button>
  );
  const savedNote = pdf && (
    <p className="recovery-pdf-note" role="status">
      <Check size={14} aria-hidden="true" />
      <span>
        {PHONE.test(navigator.userAgent)
          ? t("Saved “{file}” in Files, under On My iPhone › SEAL.", {
              file: pdf,
            })
          : t("Saved “{file}” in your Downloads folder.", { file: pdf })}
      </span>
    </p>
  );
  return (
    <>
      {step === 0 && (
        <div className="account-step recovery-words-step">
          <span className="account-step-icon">
            <NotebookPen size={22} />
          </span>
          <h3>{t("Write down your 24 recovery words")}</h3>
          <p>
            {t(
              "This app keeps your account on this device. Your recovery words restore it anywhere else, so write them down, or save them as a PDF, before receiving money.",
            )}
          </p>
          <div className="recovery-words-panel">
            {words && (
              <div className="recovery-words-head">
                <span>{t("In order, down each column")}</span>
                <button
                  type="button"
                  className="recovery-words-toggle"
                  onClick={() => setWords(undefined)}
                >
                  <EyeOff size={14} aria-hidden="true" /> {t("Hide")}
                </button>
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
                  <Eye size={15} aria-hidden="true" />{" "}
                  {t("Show my recovery words")}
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
          {savedNote}
          <div className="recovery-actions">
            <button
              type="button"
              className="button primary full-width"
              disabled={!!working || (!seen && !pdf)}
              onClick={() => {
                setWords(undefined);
                setMethod(pdf ? "code" : "words");
                setError("");
                setStep(1);
              }}
            >
              {t("I wrote them down")}
            </button>
            <button
              type="button"
              className="button secondary full-width"
              disabled={!!working || session.locked}
              onClick={savePdf}
            >
              <Download size={16} aria-hidden="true" />{" "}
              {pdf ? t("Save the PDF again") : t("Save recovery file (PDF)")}
            </button>
            {skip}
          </div>
        </div>
      )}
      {step === 1 && (
        <form
          className="account-step recovery-check"
          onSubmit={(event) => {
            event.preventDefault();
            void act(en("Checking your recovery words…"), async () => {
              if (method === "code") await verifyRecoveryCode(session, code);
              else
                await verifyRecoveryWords(
                  session,
                  asked.map((index, at) => ({ index, word: typed[at] })),
                );
              setTyped(asked.map(() => ""));
              setCode("");
              setStep(2);
            });
          }}
        >
          <span className="account-step-icon">
            <NotebookPen size={22} />
          </span>
          <h3>{t("Check your recovery words")}</h3>
          {method === "words" ? (
            <>
              <p>{t("From the words you wrote down, type these ones.")}</p>
              <div className="recovery-word-inputs">
                {asked.map((index, at) => (
                  <label className="recovery-word-input" key={index}>
                    <span className="recovery-word-number">{index + 1}</span>
                    <input
                      aria-label={t("Word {number}", { number: index + 1 })}
                      value={typed[at]}
                      onChange={(event) => {
                        const next = [...typed];
                        next[at] = event.target.value;
                        setTyped(next);
                        setError("");
                      }}
                      disabled={!!working}
                      autoComplete="off"
                      autoFocus={at === 0}
                      dir="ltr"
                      {...secretInput}
                    />
                  </label>
                ))}
              </div>
            </>
          ) : (
            <>
              <p>
                {t(
                  "Open the PDF and enter the six digits at the top right. The check stays on this device.",
                )}
              </p>
              <label className="field setup-code">
                <span>{t("Setup code")}</span>
                <input
                  inputMode="numeric"
                  autoComplete="off"
                  dir="ltr"
                  placeholder="000000"
                  maxLength={6}
                  value={code}
                  autoFocus
                  onChange={(event) => {
                    setCode(event.target.value.replace(/[^0-9]/g, ""));
                    setError("");
                  }}
                  disabled={!!working}
                />
              </label>
            </>
          )}
          <div className="recovery-actions">
            <button
              className="button primary full-width"
              disabled={
                !!working ||
                (method === "code"
                  ? code.length !== 6
                  : typed.some((word) => !word.trim()))
              }
            >
              {t("Check")}
            </button>
            {pdf && (
              <button
                type="button"
                className="text-button"
                disabled={!!working}
                onClick={() => {
                  setError("");
                  setMethod(method === "code" ? "words" : "code");
                }}
              >
                {method === "code"
                  ? t("Type the words instead")
                  : t("Use the PDF’s setup code instead")}
              </button>
            )}
            <button
              type="button"
              className="text-button"
              disabled={!!working}
              onClick={() => {
                setError("");
                setStep(0);
              }}
            >
              {t("Back to the words")}
            </button>
            {skip}
          </div>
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
              "Keep them somewhere safe. With them, or the PDF, you can restore this account on any device or on the website, even if this one is lost.",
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
