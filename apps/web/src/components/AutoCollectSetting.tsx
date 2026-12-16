import { ArrowUpRight } from "lucide-react";
import { useId } from "react";
import { useAutoCollectPreference } from "../use-auto-collect";
import { t } from "../../../shared/i18n/core";
import "./trade/trade.css";

/** Collect received reclaimable payments on their own (auto-collect.ts). On by default. */
export function AutoCollectSetting() {
  const { enabled, setEnabled } = useAutoCollectPreference();
  const id = useId();
  const help = t("Learn more");
  return (
    <div className="setting-row auto-collect-setting">
      <div>
        <strong id={`${id}-label`}>
          {t("Collect received payments automatically")}
        </strong>
        <p id={`${id}-hint`}>
          {t(
            "While SEAL is open, payments you receive move into your balance after a random 2 to 20 minutes. Small payments, under 25 times the fee, wait for you.",
          )}
        </p>
        <a
          className="text-button"
          href="https://docs.sealpool.app/send-receive/#receive-and-use-funds"
          target="_blank"
          rel="noreferrer"
          aria-label={help}
          aria-describedby={`${id}-label`}
        >
          <span aria-hidden="true">{help}</span>
          <ArrowUpRight size={15} aria-hidden="true" />
        </a>
      </div>
      <button
        type="button"
        role="switch"
        className="switch"
        aria-checked={enabled}
        aria-labelledby={`${id}-label`}
        aria-describedby={`${id}-hint`}
        onClick={() => setEnabled(!enabled)}
      >
        <span aria-hidden="true" />
      </button>
    </div>
  );
}
