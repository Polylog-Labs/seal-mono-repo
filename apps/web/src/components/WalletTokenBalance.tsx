import type { TokenConfig } from "../types";
import type { WalletTokenBalanceState } from "../wallet-balances";
import { FinancialValue } from "./FinancialValue";
import { formatTokenAmount } from "../token-amount";
import { say, t } from "../../../shared/i18n/core";

export function WalletTokenBalance({
  token,
  state,
  retry,
}: {
  token: TokenConfig;
  state?: WalletTokenBalanceState;
  retry: () => void;
}) {
  return (
    <div>
      <div className="available-line">
        <span>{t("In your wallet")}</span>
        <strong>
          <FinancialValue
            loading={state?.status === "loading"}
            available={state?.status === "ready"}
          >
            {state?.status === "ready"
              ? formatTokenAmount(
                  state.balance,
                  token.decimals,
                  token.symbol,
                  "down",
                )
              : ""}{" "}
            {token.symbol}
          </FinancialValue>
        </strong>
      </div>
      {state?.status === "error" && (
        <p className="fine-print" role="status">
          {say(state.error)}{" "}
          <button type="button" className="text-button" onClick={retry}>
            {t("Retry wallet balance")}
          </button>
        </p>
      )}
    </div>
  );
}
