import { t } from "../../../../shared/i18n/core";
import {
  formatMarkup,
  type BaseFees,
  type EthereumFees,
  type FeeToken,
  type PricedRow,
} from "../../gas-station/gas-station";
import { GasTableRow, PendingBaseFee } from "./GasTableRow";

export interface GasTokenSelection {
  token: FeeToken;
  usdc: FeeToken;
  tokens: string[];
  onToken: (symbol: string) => void;
}

/** Render the same fee calculations and token choices for live and example quotes. */
export function GasPriceTable(
  props: GasTokenSelection & {
    fees: { ethereum?: EthereumFees; base?: BaseFees };
    rows: PricedRow[];
    inUsdc?: PricedRow[];
    uniform?: number;
    demo?: boolean;
  },
) {
  const { fees, token, usdc, rows, inUsdc, uniform, demo } = props;
  return (
    <section
      className="panel gas-table-panel"
      aria-labelledby="gas-table-title"
    >
      <div className="gas-table-head">
        <div>
          <h3 id="gas-table-title">
            {demo ? t("Example fees") : t("Cost to execute now")}
          </h3>
          <p>
            {demo ? (
              t("Sandbox")
            ) : (
              <>
                {" "}
                {fees.ethereum
                  ? t("Ethereum as of block {block}", {
                      block: fees.ethereum.block.toLocaleString("en-US"),
                    })
                  : t("Ethereum unavailable")}
                {" · "}
                {fees.base ? (
                  t("Base as of block {block}", {
                    block: fees.base.block.toLocaleString("en-US"),
                  })
                ) : (
                  <PendingBaseFee />
                )}
              </>
            )}
          </p>
        </div>
        <div
          className="gas-token-picker"
          role="radiogroup"
          aria-label={t("Relayer fee token")}
        >
          {props.tokens.map((symbol) => (
            <button
              key={symbol}
              type="button"
              role="radio"
              aria-checked={symbol === token.symbol}
              className={symbol === token.symbol ? "is-selected" : ""}
              onClick={() => props.onToken(symbol)}
            >
              {symbol}
            </button>
          ))}
        </div>
      </div>
      <table className="gas-table">
        <thead>
          <tr>
            <th scope="col">{t("Action")}</th>
            <th scope="col">{t("Gas")}</th>
            <th scope="col">{t("Ethereum")}</th>
            <th scope="col">{t("Base")}</th>
            <th scope="col">
              {t("Relayer fee")}
              <small>
                {demo
                  ? t("Example relayer fee in {asset}.", {
                      asset: token.symbol,
                    })
                  : uniform !== undefined
                    ? t(
                        "Relayers set their own fees. The SEAL relayer charges {markup} above the actual cost to submit, as a margin for error. Worst-case estimates for right now, paid from your balance in {asset}, no ETH needed.",
                        { markup: formatMarkup(uniform), asset: token.symbol },
                      )
                    : t(
                        "Relayers set their own fees. The SEAL relayer charges a per-action margin above the actual cost to submit, as a margin for error. Worst-case estimates for right now, paid from your balance in {asset}, no ETH needed.",
                        { asset: token.symbol },
                      )}
              </small>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((priced, index) => (
            <GasTableRow
              key={priced.row.id}
              priced={priced}
              usdcRow={inUsdc?.[index]}
              token={token}
              usdc={usdc}
              uniform={uniform}
            />
          ))}
        </tbody>
      </table>
    </section>
  );
}
