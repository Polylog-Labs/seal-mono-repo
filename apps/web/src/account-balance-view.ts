import { en } from "../../shared/i18n/core";
import { valuePortfolio, type UsdPrices } from "./prices";
import { portfolioYield } from "./portfolio-yield";
import type { BalanceCache } from "./types";

/** Shared by the account screen and Dev fixtures; unknown history is never a confirmed zero. */
export function accountBalanceView({
  display,
  connected,
  synchronized,
  error,
  recoveryBlocked,
  pricesLoading,
  prices,
  livePrices,
  now,
}: {
  display?: Pick<BalanceCache, "tokens" | "fetchedAt" | "confirmation"> | null;
  connected: boolean;
  synchronized: boolean;
  error: string;
  recoveryBlocked: boolean;
  pricesLoading: boolean;
  prices: UsdPrices;
  livePrices: UsdPrices;
  now: number;
}) {
  const portfolio = valuePortfolio(display?.tokens || [], prices, now, true);
  const total = portfolioYield(
    { assets: portfolio.assets, fetchedAt: display?.fetchedAt || now },
    now,
  );
  const live = valuePortfolio(display?.tokens || [], livePrices, now);
  const holdings = (display?.tokens || []).filter((t) => t.balance > 0n);
  const age = holdings.length
    ? Math.max(
        0,
        Math.floor(
          (now -
            Math.min(
              ...holdings.map((t) => prices[t.token.symbol]?.updatedAt || now),
            )) /
            60000,
        ),
      )
    : 0;
  const unavailable =
    connected && !display && Boolean(error || recoveryBlocked);
  return {
    balance: total?.totalUsd ?? portfolio.totalUsd,
    partial: Boolean(display?.confirmation?.partial),
    fetchedAt: now,
    apr: portfolio.complete && display ? total?.apr : undefined,
    netApy: total?.apy,
    dailyYieldUsd: total?.dailyUsd,
    // Without every USD price the figure keeps its loading state (never "valuation unavailable");
    // the note below names what is missing.
    valuationComplete: !connected || (portfolio.complete && Boolean(total)),
    loading:
      (connected && !display && !error && !recoveryBlocked) ||
      Boolean(display && !portfolio.complete && pricesLoading),
    unavailable,
    unavailableLabel: en("Balance not synced"),
    paused:
      connected &&
      (recoveryBlocked || Boolean(error) || Boolean(display?.confirmation)),
    valuationNote: !connected
      ? undefined
      : display?.confirmation
        ? display.confirmation.partial
          ? en("Confirmed deposit · checking the rest of your account history")
          : en(
              "Transaction confirmed · balance updated · verifying in the background",
            )
        : !display
          ? en("Checking account history before confirming your balance.")
          : !synchronized || error || recoveryBlocked
            ? en("Saved account balance · verifying against chain state")
            : !holdings.length
              ? en("No assets deposited yet")
              : !portfolio.complete
                ? en`USD prices unavailable for ${portfolio.missing.join(", ")}. Your token balances remain available.`
                : !live.complete
                  ? en`Saved USD estimate · updated ${age} min ago · refreshing`
                  : age < 1
                    ? en(
                        "Market value in USD · token balances are shown below · updated just now",
                      )
                    : en`Market value in USD · token balances are shown below · updated ${age} min ago`,
    status: !connected
      ? en("Connect your wallet to start earning")
      : !display
        ? error
          ? en("Account check could not finish")
          : en("Checking account state onchain")
        : !synchronized || error || recoveryBlocked
          ? en("Saved balance · checking chain state")
          : (total?.apr ?? 0) > 0
            ? en("Earning yield")
            : holdings.length
              ? en("No yield at the current rate")
              : en("No active balance"),
  };
}
