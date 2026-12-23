import { t } from "../../../../shared/i18n/core";

/** The same choice on Shield and in the asset-specific form. */
export function ShieldMethod({
  address,
  select,
  disabled,
}: {
  address: boolean;
  select: (address: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <div className="shield-source" role="group" aria-label={t("How to shield")}>
      <button
        type="button"
        aria-pressed={!address}
        disabled={disabled}
        onClick={() => select(false)}
      >
        {t("Connected wallet")}
      </button>
      <button
        type="button"
        aria-pressed={address}
        disabled={disabled}
        onClick={() => select(true)}
      >
        {t("My deposit address")}
      </button>
    </div>
  );
}

export function shieldDescription(
  action: "deposit" | "withdraw",
  address: boolean,
) {
  if (action === "withdraw")
    return t(
      "Move funds from your private SEAL balance to a public wallet address.",
    );
  return address
    ? t(
        "Send funds from an exchange or another wallet to your own deposit address. SEAL adds them to your private balance.",
      )
    : t("Move funds from a connected wallet into your private SEAL balance.");
}

export function shieldVisibility(action: "deposit" | "withdraw") {
  return action === "deposit"
    ? t(
        "The sending address, asset and amount are public onchain. Your SEAL balance stays private.",
      )
    : t(
        "The receiving address, asset and amount are public onchain. Your remaining SEAL balance stays private.",
      );
}
