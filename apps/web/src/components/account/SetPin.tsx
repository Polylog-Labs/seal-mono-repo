import { useState, type ReactNode } from "react";
import { t } from "../../../../shared/i18n/core";
import type { PinSetup } from "../../pin-unlock";
import { passkeyMethod } from "../../passkey-unlock";
import { PasskeyIcon, usePasskeySupport } from "./PasskeyUnlock";
import { PinPad } from "./PinPad";
import { useHideOnBackground } from "./use-hide-on-background";

/** Creation, restoration and a change in Settings all require a second entry. */
export function SetPin({
  disabled,
  onConfirm,
  enableBiometrics = false,
  error,
  children,
}: {
  disabled: boolean;
  onConfirm: (choice: PinSetup) => void;
  enableBiometrics?: boolean;
  error?: string;
  children?: ReactNode;
}) {
  const [first, setFirst] = useState("");
  const [mismatch, setMismatch] = useState(false);
  useHideOnBackground(() => setFirst(""));
  const available = usePasskeySupport();
  const method = passkeyMethod();
  const [useBiometrics, setUseBiometrics] = useState(enableBiometrics);
  function enter(pin: string) {
    setMismatch(false);
    if (!first) return setFirst(pin);
    setFirst("");
    if (pin !== first) return setMismatch(true);
    onConfirm({ pin, biometrics: !!available && useBiometrics });
  }
  return (
    <div className="pin-setup">
      <PinPad
        key={first ? "confirm" : "create"}
        title={first ? t("Confirm your PIN") : t("Create a six-digit PIN")}
        detail={
          first
            ? t("Enter the same six digits again.")
            : available && method
              ? t(
                  "Your PIN unlocks SEAL on this iPhone. {method} is optional.",
                  { method },
                )
              : t("This PIN unlocks your account on this iPhone.")
        }
        disabled={disabled || available === undefined}
        onComplete={enter}
        choice={
          first ? (
            <button
              className="text-button"
              type="button"
              disabled={disabled}
              onClick={() => setFirst("")}
            >
              {t("Start over")}
            </button>
          ) : available && method ? (
            <button
              className="pin-biometric"
              type="button"
              role="switch"
              aria-checked={useBiometrics}
              disabled={disabled}
              onClick={() => setUseBiometrics(!useBiometrics)}
            >
              <PasskeyIcon size={22} />
              {t("Unlock with {method}", { method })}
              <span aria-hidden="true" />
            </button>
          ) : null
        }
        error={
          mismatch
            ? t("The PINs didn’t match. Try again.")
            : first
              ? undefined
              : error
        }
      />
      {children && <div className="pin-options">{!first && children}</div>}
    </div>
  );
}
