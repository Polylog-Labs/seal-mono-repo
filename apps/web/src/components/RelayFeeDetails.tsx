import type { RelayQuote } from "../batch";
import { formatTokenAmount } from "../token-amount";
import { t } from "../../../shared/i18n/core";

export function RelayFeeDetails({ quote }: { quote?: RelayQuote }) {
  const cost = quote?.networkCost;
  if (!cost) return null;
  return (
    <details className="strategy-details">
      <summary>{t("Execution fee")}</summary>
      <p>{t("A small execution fee to cover gas applies.")}</p>
      {cost.usdcAmount && (
        <p>
          {t(
            "Quoted execution fee: {amount} USDC equivalent, paid in your selected asset.",
            {
              amount: formatTokenAmount(
                BigInt(cost.usdcAmount),
                6,
                "USDC",
                "up",
              ),
            },
          )}
        </p>
      )}
      {cost.priceSource?.endsWith("test-reference") && (
        <p>
          {t(
            "Test-token conversion uses fresh public market reference prices. Test tokens have no monetary value.",
          )}
        </p>
      )}
      <p>
        {t(
          "Review the quote before submitting your intent for execution. The fee is fixed for the authorized intent; actual network spending can differ.",
        )}
      </p>
    </details>
  );
}
