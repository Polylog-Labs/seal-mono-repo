import { FileText, LockKeyhole, Plus, ShieldCheck } from "lucide-react";
import { useDeployments } from "../deployment-context";
import { statementScreening } from "../deposit-screening";
import { AmlReportTable } from "./AmlExplainer";
import { ReportGenerator } from "./ReportGenerator";
import { StatementVerifier } from "./StatementVerifier";
import type { Config, Session } from "../types";
import { t } from "../../../shared/i18n/core";
import "./statements.css";

/** Where the account on this device stands, for making a report. */
export type AmlAccount = "open" | "locked" | "none";

/**
 * The app's AML page (More → AML). In the centre, your own report: made and downloaded here when
 * the account is open, with what it contains below. Generation starts with account setup or unlock
 * when needed. The verifier is available to anyone, here and on /verify.
 */
export function AmlPage({
  config,
  session,
  account,
  busy = false,
  onUnlock,
  onOpenAccount,
}: {
  config: Config;
  /** The open account, when `account` is "open". */
  session?: Session;
  account: AmlAccount;
  busy?: boolean;
  /** Opens the unlock panel. */
  onUnlock: () => void;
  /** Opens the account panel: create one, or restore a saved file. */
  onOpenAccount: () => void;
}) {
  const catalog = useDeployments()?.catalog;
  const yours = account === "open" && session;
  const locked = account === "locked";
  return (
    <div className="aml-page" data-account={account}>
      <header className="aml-page-header">
        <h2>{t("Proof of funds")}</h2>
        <p>
          {t(
            "Create a statement of your SEAL activity, proved with your account’s key, or verify a report you received.",
          )}
        </p>
      </header>
      <div className="aml-columns">
        {yours ? (
          <ReportGenerator
            key={session.address}
            config={config}
            session={session}
          />
        ) : (
          <section className="panel aml-generate" aria-labelledby="aml-yours">
            <div className="aml-card-head">
              <span className="aml-card-icon">
                <FileText size={20} aria-hidden="true" />
              </span>
              <div>
                <h3 id="aml-yours">{t("Generate report")}</h3>
                <p>
                  {locked
                    ? t(
                        "Your account is saved on this device. Unlock it to make a report of your own history.",
                      )
                    : t(
                        "Generate a PDF of your activity. You can create a SEAL account or restore an existing one.",
                      )}
                </p>
              </div>
            </div>
            <button
              type="button"
              className="button primary"
              onClick={locked ? onUnlock : onOpenAccount}
              disabled={busy}
            >
              {locked ? (
                <LockKeyhole size={16} aria-hidden="true" />
              ) : (
                <Plus size={16} aria-hidden="true" />
              )}
              <span>
                {locked
                  ? t("Unlock to generate a report")
                  : t("Create an account to generate a report")}
              </span>
            </button>
          </section>
        )}
        <section className="panel aml-verify" aria-labelledby="aml-verify">
          <div className="aml-card-head">
            <span className="aml-card-icon">
              <ShieldCheck size={20} aria-hidden="true" />
            </span>
            <div>
              <h3 id="aml-verify">{t("Verify a report")}</h3>
              <p>
                {statementScreening
                  ? t(
                      "Check the report against the blockchain and screen its funding addresses.",
                    )
                  : t(
                      "Check the report against the blockchain. Funding addresses aren’t screened.",
                    )}
              </p>
            </div>
          </div>
          <StatementVerifier catalog={catalog} compact />
        </section>
      </div>
      <section className="aml-explainer" aria-labelledby="aml-what">
        <h3 id="aml-what">{t("What a report is")}</h3>
        <AmlReportTable headingId="aml-what" />
      </section>
    </div>
  );
}
