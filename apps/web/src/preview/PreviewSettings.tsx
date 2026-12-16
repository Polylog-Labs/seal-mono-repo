import { DocumentationLink } from "../components/DocumentationLink";
import { t } from "../../../shared/i18n/core";
import { ArrowRight } from "lucide-react";
import type { PreviewDialogKind } from "./PreviewDialog";

/** Sandbox-only settings section. The live app never renders it. */
export function SandboxAbout({
  reset,
  open,
}: {
  reset: (empty?: boolean) => void;
  open: (kind: PreviewDialogKind) => void;
}) {
  return (
    <section
      className="panel settings-panel"
      aria-label={t("About the sandbox")}
    >
      <div className="panel-heading">
        <h2>{t("About the sandbox")}</h2>
      </div>
      <p className="demo-settings-description">
        {t(
          "Your sandbox activity is saved on this device. Reset the demo to clear it and restore the example balances.",
        )}{" "}
        {t(
          "Demo prices are fixed. Earnings while away use your last saved net rate.",
        )}
      </p>
      <DocumentationLink />
      <div className="setting-row">
        <div>
          <strong>{t("Start fresh")}</strong>
          <p>{t("See what a new account looks like.")}</p>
        </div>
        <button className="button secondary" onClick={() => reset(true)}>
          {t("Start empty")}
        </button>
      </div>
      <div className="setting-row">
        <div>
          <strong>{t("Reset demo")}</strong>
          <p>{t("Restore example balances and transfers.")}</p>
        </div>
        <button className="button secondary" onClick={() => reset()}>
          {t("Reset")}
        </button>
      </div>
      <details className="demo-details">
        <summary>{t("Recovery words")}</summary>
        <p>
          {t(
            "Keep your 24 words safe. Anyone with them can open your account.",
          )}
        </p>
      </details>
      <button className="text-button" onClick={() => open("help")}>
        {t("How SEAL works")} <ArrowRight size={15} />
      </button>
    </section>
  );
}
