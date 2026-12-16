import { ArrowDownLeft } from "lucide-react";
import { t } from "../../../shared/i18n/core";
import { NotificationBell } from "../components/account/NotificationBell";

export function DemoNotifications({
  incoming,
  view,
}: {
  incoming: number;
  view: () => void;
}) {
  return (
    <NotificationBell name={t("Demo account")} count={incoming}>
      {(close) =>
        incoming > 0 && (
          <div className="notification-item notification-payment">
            <ArrowDownLeft
              className="notification-icon"
              size={18}
              aria-hidden="true"
            />
            <div>
              <strong>{t("Payments to claim")}</strong>
              <p>
                {t(
                  "An example payment from Sam is ready. See how receiving privately works.",
                )}
              </p>
              <div className="notification-actions">
                <button
                  type="button"
                  className="button secondary small-button"
                  onClick={() => {
                    close();
                    view();
                  }}
                >
                  {t("Try receiving")}
                </button>
              </div>
            </div>
          </div>
        )
      }
    </NotificationBell>
  );
}
