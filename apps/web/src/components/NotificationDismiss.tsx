import { t } from "../../../shared/i18n/core";
import { CloseLabel } from "./CloseLabel";

export function NotificationDismiss({ dismiss }: { dismiss: () => void }) {
  return (
    <button
      type="button"
      className="icon-button"
      onClick={dismiss}
      aria-label={t("Dismiss notification")}
    >
      <CloseLabel size={15} dismiss />
    </button>
  );
}
