import { RelayerStatus, useRelayerAvailability } from "./RelayerStatus";
import { ShieldCheck, Wallet } from "lucide-react";
import { useEffect, useId, useRef } from "react";
import { say, t } from "../../../shared/i18n/core";

export type SubmissionMethod = "wallet" | "relayer";
export function SubmissionChoice({
  value,
  onChange,
  disabled,
  relayAvailable,
  deposit = false,
  operation = "swap",
  relayerOnly = false,
  autoDisabled = false,
  demo = false,
  relayerDetail,
  unavailableRelayerDetail,
  walletNote,
}: {
  value?: SubmissionMethod;
  onChange?: (value: SubmissionMethod) => void;
  disabled?: boolean;
  relayAvailable: boolean;
  deposit?: boolean;
  operation?: string;
  relayerOnly?: boolean;
  autoDisabled?: boolean;
  demo?: boolean;
  relayerDetail?: string;
  unavailableRelayerDetail?: string;
  /** What sending from the wallet reveals, when it says more than the default. */
  walletNote?: string;
}) {
  const id = useId();
  const reachable = useRelayerAvailability(
    deposit ? "deposit" : operation,
    relayAvailable,
  );
  const available = demo || reachable;
  const manual = useRef(false);
  useEffect(() => {
    if (!disabled && !autoDisabled && !manual.current) {
      const preferred = available || relayerOnly ? "relayer" : "wallet";
      if (value !== preferred) onChange?.(preferred);
    }
  }, [available, value, disabled, onChange, relayerOnly, autoDisabled]);
  const choose = (method: SubmissionMethod) => {
    manual.current = true;
    onChange?.(method);
  };
  return (
    <fieldset className="submission-choice" disabled={disabled}>
      <legend>{t("Submit with")}</legend>
      <div className="submission-options">
        <label className={value === "relayer" ? "selected" : ""}>
          <input
            type="radio"
            name={id}
            disabled={!available}
            value="relayer"
            checked={value === "relayer"}
            onChange={() => choose("relayer")}
          />
          <ShieldCheck size={18} />
          <span>
            <strong>
              {t("ZK Intent Service")}{" "}
              {demo ? (
                <small>{t("· Demo")}</small>
              ) : (
                relayAvailable && <RelayerStatus />
              )}
            </strong>
            <small>
              {!relayAvailable
                ? say(
                    unavailableRelayerDetail ??
                      t("Unavailable for this action"),
                  )
                : relayerDetail !== undefined
                  ? say(relayerDetail)
                  : deposit
                    ? t("No ETH needed")
                    : t("Pay from private balance")}
            </small>
          </span>
        </label>
        {!relayerOnly && (
          <label className={value === "wallet" ? "selected" : ""}>
            <input
              type="radio"
              name={id}
              value="wallet"
              checked={value === "wallet"}
              onChange={() => choose("wallet")}
            />
            <Wallet size={18} />
            <span>
              <strong>{t("Wallet")}</strong>
              <small>{t("Pay gas in ETH")}</small>
            </span>
          </label>
        )}
      </div>
      {/* The demo says it moves no funds in its subtitle already. */}
      {!demo && !(deposit && value === "relayer") && (
        <p className="submission-explanation">
          {value === "wallet"
            ? walletNote !== undefined
              ? say(walletNote)
              : t(
                  "Your wallet pays gas and is public as the transaction sender.",
                )
            : value === "relayer"
              ? t(
                  "Authorize execution with your proof. The execution fee includes gas.",
                )
              : t(
                  "Choose who submits the transaction before reviewing your quote.",
                )}
        </p>
      )}
    </fieldset>
  );
}
