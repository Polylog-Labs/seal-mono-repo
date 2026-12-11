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
          "Explore with demo funds and simulated transactions. Your sandbox activity is saved on this device. Reset the demo to clear it and restore the example balances. Connecting a wallet exits the sandbox and opens your separate real account.",
        )}
      </p>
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
        <summary>{t("Fees and account recovery")}</summary>
        <p>
          {t(
            "New pools launch with zero protocol fees. Current rates and scheduled changes appear below. SEAL takes no fee on yield. A real account is one encrypted file plus its password. Keep a current copy of the file somewhere safe; with the password it restores the account on any device.",
          )}
        </p>
      </details>
      <button className="text-button" onClick={() => open("help")}>
        {t("How SEAL works")} <ArrowRight size={15} />
      </button>
    </section>
  );
}
