import { Check } from "lucide-react";
import { say } from "../../../shared/i18n/core";
import { NotificationDismiss } from "./NotificationDismiss";

export function AccountNotification({
  message,
  dismiss,
}: {
  message: string;
  dismiss: () => void;
}) {
  return (
    <div className="toast" role="status">
      <Check size={18} aria-hidden="true" />
      {say(message)}
      <NotificationDismiss dismiss={dismiss} />
    </div>
  );
}
