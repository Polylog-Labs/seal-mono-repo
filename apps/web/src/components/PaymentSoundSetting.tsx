import { Volume2, VolumeX } from "lucide-react";
import {
  playPaymentSound,
  preparePaymentSounds,
  usePaymentSounds,
} from "../payment-sounds";
import { t } from "../../../shared/i18n/core";

export function PaymentSoundSetting() {
  const { enabled, setEnabled } = usePaymentSounds();
  return (
    <div className="setting-row payment-sound-setting">
      <div>
        <strong>{t("Payment sounds")}</strong>
        <p>
          {t("Play a sound when a payment arrives or a transaction succeeds.")}
        </p>
      </div>
      <div className="scanner-actions">
        <button
          type="button"
          className="button secondary"
          aria-pressed={enabled}
          onClick={() => setEnabled(!enabled)}
        >
          {enabled ? <Volume2 size={16} /> : <VolumeX size={16} />}{" "}
          {enabled ? t("Sounds on") : t("Sounds off")}
        </button>
        <button
          type="button"
          className="text-button"
          disabled={!enabled}
          onClick={() => {
            preparePaymentSounds();
            playPaymentSound();
          }}
        >
          {t("Preview sound")}
        </button>
      </div>
    </div>
  );
}
