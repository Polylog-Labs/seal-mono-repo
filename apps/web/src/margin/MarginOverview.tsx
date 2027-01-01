import { useEffect, useState } from "react";
import { ArrowRight, RefreshCw } from "lucide-react";
import { t } from "../../../shared/i18n/core";
import { TokenPair } from "../components/TokenBadge";
import type { MarginMarket, PositionDetails } from "./quotes";
import { asDollars, marginDollars, marginValue } from "./valuation";
import "./overview.css";

export function overviewPositions(
  market: MarginMarket | undefined,
  positions: PositionDetails[],
  loading: boolean,
  incomplete: boolean,
) {
  const values = market && marginValue(market, positions);
  const rows = values?.rows ?? [];
  const checking = !incomplete && loading;
  return {
    rows,
    checking,
    incomplete,
    equity:
      !checking && !incomplete && values && rows.length
        ? asDollars(values.equity)
        : undefined,
    bridged: market?.network.stake === false,
  };
}

type Destination = "margin" | "leverage" | "settings";
export type MarginTarget = Pick<
  PositionDetails,
  "account" | "instrument" | "side" | "funding"
>;

/** Navigation hints stay in memory. The desk always reads the position again. */
export function useMarginTarget(
  page: string,
  navigate: (next: Destination) => void,
) {
  const [target, setTarget] = useState<MarginTarget & { page: Destination }>();
  useEffect(() => {
    if (target && target.page !== page) setTarget(undefined);
  }, [page, target]);
  function view(
    next: Destination,
    { account, instrument, side, funding }: MarginTarget,
  ) {
    if (next !== "settings")
      setTarget({ account, instrument, side, funding, page: next });
    navigate(next);
  }
  return { target: target?.page === page ? target : undefined, view };
}

type Props = {
  book: ReturnType<typeof overviewPositions>;
  hidden: boolean;
  trading: { margin: boolean; leverage: boolean };
  navigate: (page: Destination, position: MarginTarget) => void;
  refresh: () => void;
  refreshing?: boolean;
  disabled?: boolean;
};

export function MarginOverview({
  book,
  hidden,
  trading,
  navigate,
  refresh,
  refreshing,
  disabled,
}: Props) {
  const { rows, checking, incomplete, bridged } = book;
  if (!rows.length && !checking && !incomplete) return null;
  return (
    <section
      className="panel overview-margin"
      aria-label={t("Margin positions")}
      aria-busy={refreshing}
    >
      <header>
        <h2>{t("Margin positions")}</h2>
        <button
          className="icon-button"
          disabled={disabled || checking || refreshing}
          aria-label={t("Refresh markets")}
          onClick={refresh}
        >
          <RefreshCw
            size={16}
            className={refreshing ? "refresh-spinning" : undefined}
          />
        </button>
      </header>
      {(checking || incomplete) && (
        <p role="status">
          {incomplete
            ? t(
                "Some positions could not be read. The balance above excludes margin.",
              )
            : t("Checking positions…")}
        </p>
      )}
      {rows.map(({ position: p, equity, pnl, leverage }) => {
        const { base, quote } = p.instrument;
        const loop = p.side === "loop";
        const label = loop
          ? t("Looped yield")
          : p.side === "short"
            ? t("Short {symbol}", { symbol: base })
            : t("Long {symbol}", { symbol: base });
        const destination =
          loop && trading.leverage
            ? "leverage"
            : trading.margin && (!loop || bridged)
              ? "margin"
              : "settings";
        return (
          <div key={p.account} className="overview-margin-row">
            <div className="overview-margin-pair">
              <TokenPair first={base} second={quote} />
              <div>
                <b>
                  {label}
                  {loop ? " · " + base : ""} / {quote}
                </b>
                <small>
                  {p.funding === "seal" ? t("SEAL balance") : t("Wallet")}
                  {leverage !== undefined &&
                    " · " + (leverage / 100).toFixed(2) + "×"}
                </small>
              </div>
            </div>
            <div>
              <small>{t("Equity")}</small>
              <b>{hidden ? "••••" : marginDollars(equity)}</b>
            </div>
            <div>
              <small>{t("P&L")}</small>
              <b
                data-pnl={
                  !hidden && pnl ? (pnl > 0n ? "up" : "down") : undefined
                }
              >
                {hidden ? "••••" : marginDollars(pnl, true)}
              </b>
            </div>
            <div>
              <small>{t("Health factor")}</small>
              <b>
                {!p.debt
                  ? "∞"
                  : (Number(p.health / 10n ** 16n) / 100).toFixed(2)}
              </b>
            </div>
            <button
              type="button"
              className="button secondary"
              disabled={disabled}
              onClick={() => navigate(destination, p)}
            >
              {destination === "settings" ? t("Settings") : t("View position")}{" "}
              <ArrowRight size={14} />
            </button>
          </div>
        );
      })}
      {!!rows.length && (
        <p>
          {t(
            "Equity is collateral minus debt. P&L excludes gas and future exit costs.",
          )}
        </p>
      )}
    </section>
  );
}
