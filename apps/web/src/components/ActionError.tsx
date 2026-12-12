import {
  isWalletNotice,
  safeErrorMessage,
  walletRejection,
} from "../wallet-errors";
import { en, say } from "../../../shared/i18n/core";

export function ActionError({
  message,
  className = "",
}: {
  message: string;
  className?: string;
}) {
  if (!message) return null;
  const display =
    walletRejection({ message }) ??
    safeErrorMessage(
      message,
      en("The request could not be completed. Please try again."),
    );
  const declined = isWalletNotice(display);
  return (
    <div
      className={`${declined ? "fine-print" : "form-error"} ${className}`.trim()}
      role={declined ? "status" : "alert"}
    >
      {say(display)}
    </div>
  );
}
