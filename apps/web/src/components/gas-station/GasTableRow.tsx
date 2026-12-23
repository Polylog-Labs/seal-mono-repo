import { say, t } from "../../../../shared/i18n/core";
import { FinancialValue } from "../FinancialValue";
import {
  formatEth,
  formatGas,
  formatMarkup,
  formatToken,
  formatUsd,
  type FeeToken,
  type PricedFee,
  type PricedRow,
} from "../../gas-station/gas-station";

export function PendingBaseFee() {
  return (
    <span className="gas-pending-base">
      {t("Base")} <FinancialValue loading />
    </span>
  );
}

function Cost({ cost }: { cost?: { wei: bigint; usd?: number } }) {
  if (!cost) return <span className="gas-unavailable">{t("Unavailable")}</span>;
  return (
    <>
      <strong>{formatEth(cost.wei)}</strong>
      <span>{formatUsd(cost.usd) ?? t("USD unavailable")}</span>
    </>
  );
}

function feeText(fee: PricedFee | undefined, token: FeeToken) {
  if (!fee) return t("Unavailable");
  return fee.units === undefined
    ? t("{amount} · price unavailable", { amount: formatEth(fee.totalWei) })
    : formatToken(fee.units, token.decimals, token.symbol);
}

export function GasTableRow({
  priced,
  usdcRow,
  token,
  usdc,
  uniform,
}: {
  priced: PricedRow;
  usdcRow?: PricedRow;
  token: FeeToken;
  usdc: FeeToken;
  uniform?: number;
}) {
  const { row, relay } = priced;
  return (
    <tr>
      <th scope="row" data-label={t("Action")}>
        <strong>{say(row.label)}</strong>
        {row.detail && <span>{say(row.detail)}</span>}
      </th>
      <td data-label={t("Gas")}>
        <strong>{formatGas(row.gas.gas)}</strong>
        {row.oneNote && row.oneNote.gas !== row.gas.gas && (
          <span>{t("1 note: {gas}", { gas: formatGas(row.oneNote.gas) })}</span>
        )}
      </td>
      <td data-label={t("Ethereum")}>
        <Cost cost={priced.ethereum} />
      </td>
      <td data-label={t("Base")}>
        {priced.base ? (
          <Cost cost={priced.base} />
        ) : (
          <>
            <strong>
              <FinancialValue loading />
            </strong>
            <span aria-hidden="true">
              <FinancialValue loading />
            </span>
          </>
        )}
      </td>
      <td data-label={t("Relayer fee")}>
        {row.payer === "solver" ? (
          <span className="gas-muted">{t("Paid by the solver")}</span>
        ) : !relay ? (
          <span className="gas-muted">{t("Not relayed")}</span>
        ) : (
          <div className="gas-fee">
            <strong>{feeText(relay.ethereum, token)}</strong>
            <span>
              {relay.base ? (
                t("Base {fee}", { fee: feeText(relay.base, token) })
              ) : (
                <PendingBaseFee />
              )}
              {uniform === undefined && ` · +${formatMarkup(relay.markupBps)}`}
            </span>
            {usdcRow?.relay?.ethereum?.units !== undefined && (
              <span>≈ {feeText(usdcRow.relay.ethereum, usdc)}</span>
            )}
          </div>
        )}
      </td>
    </tr>
  );
}
