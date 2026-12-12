import { useEffect } from "react";
import { ShieldCheck } from "lucide-react";
import { AmlLede, AmlPoints } from "./AmlExplainer";
import { StatementVerifier } from "./StatementVerifier";
import { t } from "../../../shared/i18n/core";
import { Rich } from "../../../shared/i18n/Rich";
import "./statements.css";

/**
 * /verify, the standalone AML page for whoever was handed a report (a bank, an accountant): what an
 * AML report is, then the check of one. It runs without the app or an account; the URL is printed
 * on every PDF. The app's own AML page (the footer's "AML") shares these parts and adds making one.
 */
export default function VerifyStatementPage() {
  useEffect(() => {
    const title = document.title;
    document.title = "AML · SEAL";
    return () => {
      document.title = title;
    };
  }, []);
  return (
    <main className="statement-verify-page">
      <div className="statement-verify">
        <header className="aml-intro">
          <h1>
            <ShieldCheck size={22} />{" "}
            {t("AML: show where your funds came from")}
          </h1>
          <AmlLede />
          <AmlPoints />
          <p className="aml-make">
            <Rich
              text="To make your own, open the <a>SEAL app’s AML page</a> and choose Generate report."
              tags={{ a: (text) => <a href="/?page=aml">{text}</a> }}
            />
          </p>
        </header>
        <h2 className="statement-verify-heading">{t("Verify a report")}</h2>
        <StatementVerifier />
      </div>
    </main>
  );
}
