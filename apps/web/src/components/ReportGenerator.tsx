import { useEffect, useId, useRef, useState } from "react";
import { ChevronDown, Download, FileDown, FileText } from "lucide-react";
import { statementDisclosure, type StatementBuildStep } from "@seal-pool/sdk/stark";
import {
  downloadStatementPdf,
  makeStatement,
  reportSummary,
  statementFileName,
  type MadeStatement,
} from "../statements";
import { statementScreening } from "../deposit-screening";
import { StatementView } from "./StatementView";
import { appShell } from "../platform/shell";
import { useMobileLayout } from "../../../shared/use-phone-layout";
import type { Config, Session } from "../types";
import { en, say, t } from "../../../shared/i18n/core";
import "./statements.css";

type Choice = "all" | "range";

const CHOICES: readonly (readonly [Choice, string, string])[] = [
  ["all", en("Whole history"), en("Every deposit, withdrawal and payment, and your balance.")],
  ["range", en("Date range"), en("Only what happened between two dates, and your balance.")],
];

const toSeconds = (date: string, end = false) =>
  Math.floor(Date.parse(`${date}T${end ? "23:59:59" : "00:00:00"}Z`) / 1000);

/** What went wrong, in plain words: our own messages as they are, anything else in general. */
function plain(failure: unknown) {
  if (failure instanceof Error && /private pool|SEAL address|key proof/.test(failure.message))
    return failure.message;
  return en("Couldn’t read the chain to make your report. Check your connection, then try again.");
}

/**
 * The report is generated locally. On mobile and in the installed apps the
 * user can review it before explicitly opening an export sheet.
 */
export function ReportGenerator({ config, session }: { config: Config; session: Session }) {
  const id = useId();
  const mobile = useMobileLayout();
  const previewFirst = appShell || mobile;
  const form = useRef<HTMLElement>(null);
  const [choice, setChoice] = useState<Choice>("all");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [audience, setAudience] = useState("");
  const [reference, setReference] = useState("");
  const [step, setStep] = useState<{
    step: StatementBuildStep | "pdf";
    done?: number;
    total?: number;
  }>();
  const [error, setError] = useState("");
  const [made, setMade] = useState<MadeStatement>();
  const working = step !== undefined;
  const result = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (made && !working) result.current?.focus();
  }, [made, working]);

  // A changed audience, reference or date range needs a new signed statement.
  function revise() {
    setMade(undefined);
    setError("");
  }

  async function savePdf(report: MadeStatement) {
    setError("");
    setStep({ step: "pdf" });
    try {
      await downloadStatementPdf(report, config);
    } catch (failure) {
      if (!(failure instanceof Error && failure.name === "AbortError"))
        setError(en("Couldn’t save the file. Try again."));
    } finally {
      setStep(undefined);
    }
  }

  async function generate() {
    setError("");
    let scope;
    if (choice === "range") {
      if (!from || !to) return setError(en("Choose both dates."));
      scope = {
        kind: "range" as const,
        from: toSeconds(from),
        to: toSeconds(to, true),
      };
      if (scope.to < scope.from)
        return setError(en("The range ends before it starts."));
    } else scope = { kind: "all" as const };
    setMade(undefined);
    setStep({ step: "chain" });
    try {
      const statement = await makeStatement(
        config,
        session,
        { scope, audience, reference },
        (s, done, total) => setStep({ step: s, done, total }),
      );
      // A slow proof can finish after navigation, an account switch or a lock.
      if (!form.current) return;
      setMade(statement);
      if (!previewFirst) await savePdf(statement);
    } catch (failure) {
      setError(plain(failure));
    } finally {
      setStep(undefined);
    }
  }
  const progress =
    step?.step === "chain"
      ? t("Reading the chain…")
      : step?.step === "screening" && statementScreening
        ? t("Screening the funding addresses…")
        : step?.step === "proving"
          ? t("Proving with your key: {done} of {total}…", {
              done: Math.min((step.done ?? 0) + 1, step.total ?? 1),
              total: step.total ?? 1,
            })
          : step?.step === "pdf"
            ? t("Saving the PDF…")
            : "";

  return (
    <div className="report-generator">
      <section
        ref={form}
        className="panel aml-generate"
        aria-labelledby={`${id}-title`}
      >
        <div className="aml-card-head">
          <span className="aml-card-icon">
            <FileText size={20} aria-hidden="true" />
          </span>
          <div>
            <h3 id={`${id}-title`}>{t("Generate report")}</h3>
            <p>
              {t(
                "Your PDF includes private activity. Only share it with someone you trust.",
              )}
            </p>
          </div>
        </div>
        <fieldset className="report-scope" disabled={working} onChange={revise}>
          <legend>{t("What to include")}</legend>
          <div className="report-choices">
            {CHOICES.map(([value, label, hint]) => (
              <label
                key={value}
                className="report-choice"
                data-selected={choice === value || undefined}
              >
                <input
                  type="radio"
                  name={`${id}-scope`}
                  checked={choice === value}
                  onChange={() => setChoice(value)}
                />
                <span>
                  <strong>{say(label)}</strong>
                  <small>{say(hint)}</small>
                </span>
              </label>
            ))}
          </div>
          {choice === "range" && (
            <div className="report-fields">
              <div className="statement-dates">
                <label>
                  {t("From (UTC)")}
                  <input
                    type="date"
                    value={from}
                    onChange={(e) => setFrom(e.target.value)}
                  />
                </label>
                <label>
                  {t("To (UTC)")}
                  <input
                    type="date"
                    value={to}
                    onChange={(e) => setTo(e.target.value)}
                  />
                </label>
              </div>
            </div>
          )}
        </fieldset>
        <details className="report-more">
          <summary>
            {t("Add a name or reference")}{" "}
            <ChevronDown size={15} aria-hidden="true" />
          </summary>
          <div className="report-fields" onChange={revise}>
            <label>
              {t("For")}
              <input
                value={audience}
                maxLength={200}
                onChange={(e) => setAudience(e.target.value)}
                placeholder={t("Who you’re giving it to")}
                disabled={working}
              />
            </label>
            <label>
              {t("Reference")}
              <input
                value={reference}
                maxLength={200}
                onChange={(e) => setReference(e.target.value)}
                placeholder={t("Their case or reference number")}
                disabled={working}
              />
            </label>
            <p className="statement-hint">
              {t(
                "Both are bound by your key proofs, so the report can’t be passed off as made for someone else.",
              )}
            </p>
          </div>
        </details>
        <button
          type="button"
          className={`button ${made && previewFirst ? "secondary" : "primary"} full-width`}
          onClick={() => void generate()}
          disabled={working}
        >
          <FileDown size={16} aria-hidden="true" />{" "}
          {working && !made ? t("Making your report…") : t("Generate report")}
        </button>
        {progress && (
          <p className="report-progress" role="status">
            {progress}
          </p>
        )}
        {error && (
          <p className="form-error" role="alert">
            {say(error)}
          </p>
        )}
        {made && (
          <div
            className="report-result"
            role="status"
            tabIndex={-1}
            ref={result}
          >
            <p>
              <strong>{t("Report ready")}</strong>{" "}
              {statementFileName(made.statement)} · {reportSummary(made)}
            </p>
            <button
              type="button"
              className={previewFirst ? "button primary" : "button secondary"}
              disabled={working}
              onClick={() => void savePdf(made)}
            >
              <Download size={15} aria-hidden="true" /> {t("Save PDF")}
            </button>
          </div>
        )}
      </section>
      {made && (
        <section
          className="panel report-preview"
          aria-labelledby={`${id}-contents`}
        >
          <h3 id={`${id}-contents`}>{t("What your report contains")}</h3>
          <StatementView
            statement={made.statement}
            activity={made.activity}
            positions={config.sealPool?.positions ?? []}
            network={config.chainName}
          />
          <details className="report-more">
            <summary>
              {t("What this file reveals to whoever holds it")}{" "}
              <ChevronDown size={15} aria-hidden="true" />
            </summary>
            <ul className="report-reveals">
              {statementDisclosure(made.statement).map((line) => (
                <li key={line}>{say(line)}</li>
              ))}
            </ul>
          </details>
        </section>
      )}
    </div>
  );
}
