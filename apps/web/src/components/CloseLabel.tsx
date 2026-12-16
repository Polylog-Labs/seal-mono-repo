import { X } from "lucide-react";
import { t } from "../../../shared/i18n/core";
import "./close-label.css";

/** The button keeps its specific accessible name and keyboard behaviour.
 * Narrow layouts use the same text control in Safari and the installed app. */
export function CloseLabel({
  size = 20,
  dismiss = false,
}: {
  size?: number;
  dismiss?: boolean;
}) {
  return (
    <>
      <X className="desktop-close" size={size} aria-hidden="true" />
      <span className="phone-close" aria-hidden="true">
        {dismiss ? t("Dismiss") : t("Close")}
      </span>
    </>
  );
}
