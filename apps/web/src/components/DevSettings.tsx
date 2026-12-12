import { PendingContent } from "./PendingContent";
import { lazy, Suspense, useState } from "react";
import { createPortal } from "react-dom";
import { FlaskConical } from "lucide-react";
import type { Config } from "../types";
import { t } from "../../../shared/i18n/core";

const StatePreview = lazy(() =>
  import("../preview/StatePreview").then((m) => ({ default: m.StatePreview })),
);

/** Developer-only controls. Always the last section on the settings page. */
export function DevSettings({
  config,
  uiStates = false,
}: {
  config: Config;
  /** Offer the example-data screen previews (sandbox only). */
  uiStates?: boolean;
}) {
  const [preview, setPreview] = useState(false);
  return (
    <>
      <section
        className="panel settings-panel settings-dev"
        aria-label={t("Dev settings")}
      >
        <div className="panel-heading">
          <h2>{t("Dev")}</h2>
          <FlaskConical size={20} />
        </div>
        {uiStates && (
          <div className="setting-row">
            <div>
              <strong>{t("UI states")}</strong>
              <p>{t("Explore the app’s screens with example data.")}</p>
            </div>
            <button
              className="button secondary"
              onClick={() => setPreview(true)}
            >
              {t("Preview UI states")}
            </button>
          </div>
        )}
      </section>
      {preview &&
        createPortal(
          <Suspense
            fallback={<PendingContent label={t("Opening previews…")} />}
          >
            <StatePreview config={config} close={() => setPreview(false)} />
          </Suspense>,
          document.body,
        )}
    </>
  );
}
