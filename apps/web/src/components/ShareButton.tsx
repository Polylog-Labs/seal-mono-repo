import { Share } from "lucide-react";
import { say } from "../../../shared/i18n/core";
import { touchDevice } from "./account/AccountFlowParts";

/**
 * The phone's share sheet, beside a copy button: it reaches every app and has its own Copy,
 * which works where a page's copy can't. Shown only on a touch device that has one.
 */
export function ShareButton({
  text,
  label,
  className = "button secondary",
}: {
  text: string;
  label: string;
  className?: string;
}) {
  if (typeof navigator.share !== "function" || !touchDevice()) return null;
  return (
    <button
      type="button"
      className={className}
      onClick={() => {
        // Closing the sheet rejects; there is nothing to say then.
        void navigator.share({ text }).catch(() => {});
      }}
    >
      <Share size={16} aria-hidden="true" /> {say(label)}
    </button>
  );
}
