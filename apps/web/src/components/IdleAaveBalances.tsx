import { ASSETS, type TokenSymbol } from "../assets";
import type { IdleAaveSplit } from "../idle-aave-split";
import { money } from "../math";
import { formatTokenAmount } from "../token-amount";
import { TokenBadge } from "./TokenBadge";
import { t } from "../../../shared/i18n/core";
import "./position-workspace.css";

/** USD, or a dash while it has no price. */
const usd = (value: number | undefined) =>
  value === undefined ? "—" : money(value);

/** The summary's line: what is idle and what is in Aave, in USD. */
export function idleAaveTotals(
  split: IdleAaveSplit,
  { hidden, shown }: { hidden: boolean; shown: boolean },
) {
  if (!shown) return undefined;
  if (hidden)
    return t("Idle {idle} · Aave {aave}", { idle: "••••", aave: "••••" });
  const partial = split.complete ? "" : "+";
  return t("Idle {idle} · Aave {aave}", {
    idle: money(split.idleUsd) + partial,
    aave: money(split.aaveUsd) + partial,
  });
}

/**
 * Per asset, what is idle in the pool and what is supplied to Aave, with both totals: the two
 * sides of a conversion, beside the conversion ticket.
 */
export function IdleAaveBalances({
  split,
  hidden,
  shown,
}: {
  split: IdleAaveSplit;
  /** The balance is hidden: amounts show as dots. */
  hidden: boolean;
  /** Balances are on screen (saved or synced); before that, dashes. */
  shown: boolean;
}) {
  const amount = (
    units: bigint,
    decimals: number,
    symbol: string,
    value?: number,
  ) =>
    hidden ? (
      "••••"
    ) : (
      <>
        {formatTokenAmount(units, decimals, symbol, "down")}
        <small className="idle-aave-usd">{units ? usd(value) : "—"}</small>
      </>
    );
  return (
    <section
      className="panel position-panel idle-aave-balances"
      aria-labelledby="idle-aave-title"
    >
      <div className="position-panel-heading">
        <div>
          <h2 id="idle-aave-title">{t("Idle and Aave balances")}</h2>
          <p>
            {t(
              "Idle balances stay in the pool. Aave balances are supplied to Aave and earn variable yield.",
            )}
          </p>
        </div>
      </div>
      <div className="position-table">
        <table>
          <thead>
            <tr>
              <th scope="col">{t("Asset")}</th>
              <th scope="col">{t("Idle")}</th>
              <th scope="col">{t("In Aave")}</th>
            </tr>
          </thead>
          <tbody>
            {shown && split.rows.length === 0 && (
              <tr>
                <td colSpan={3} className="idle-aave-empty">
                  {t("Nothing deposited yet.")}
                </td>
              </tr>
            )}
            {shown &&
              split.rows.map((row) => (
                <tr key={row.symbol} data-testid={`idle-aave-${row.symbol}`}>
                  <th scope="row">
                    <span className="position-token">
                      {Object.hasOwn(ASSETS, row.symbol) && (
                        <TokenBadge symbol={row.symbol as TokenSymbol} />
                      )}
                      <span>{row.symbol}</span>
                    </span>
                  </th>
                  <td>
                    {amount(row.idle, row.decimals, row.symbol, row.idleUsd)}
                  </td>
                  <td>
                    {amount(row.aave, row.decimals, row.symbol, row.aaveUsd)}
                  </td>
                </tr>
              ))}
          </tbody>
          <tfoot>
            <tr data-testid="idle-aave-total">
              <th scope="row">{t("Total")}</th>
              <td>{!shown ? "—" : hidden ? "••••" : money(split.idleUsd)}</td>
              <td>{!shown ? "—" : hidden ? "••••" : money(split.aaveUsd)}</td>
            </tr>
          </tfoot>
        </table>
      </div>
      {shown && !hidden && !split.complete && (
        <p className="fine-print">
          {t("Totals leave out assets without a USD price.")}
        </p>
      )}
    </section>
  );
}
