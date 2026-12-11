import { ArrowRight } from "lucide-react";
import type { FeeRate } from "@seal-pool/sdk/protocol-fees";
import type { Config } from "../types";
import { feePercent, feeText, useProtocolFees } from "../fee-policy";
import { dateLocale, en, say, t } from "../../../shared/i18n/core";
/** No fee parameter exists for these: 0% by construction, and no key can enable one. */
const unpriced = [
  en("Deposit", "noun"),
  en("Withdrawal"),
  en("Position conversion"),
  en("Private send, claim or reclaim"),
];
const scheduledText = (rate: FeeRate) =>
  rate.pending.availableAt
    ? t("{fee} · Eligible {date}", {
        fee: say(feeText(rate.pending.bps)),
        date: new Date(rate.pending.availableAt * 1000).toLocaleString(
          dateLocale(),
        ),
      })
    : t("None");

export function ProtocolFeesPanel({
  config,
  onViewPool,
}: {
  config: Config;
  /** Opens the Pool page in place. */
  onViewPool?: () => void;
}) {
  const { value, error } = useProtocolFees(config);
  const hasIntents = Boolean(config.walletDeployment?.intents || config.preview);
  // Every fee this deployment can charge, read from its contract.
  const rated: { label: string; rate?: FeeRate; payer?: string }[] = [
    ...(hasIntents
      ? [
          {
            label: t("Swap and limit-order fills"),
            rate: value?.intentFill,
            payer: t("paid by the solver"),
          },
        ]
      : []),
  ];
  const scheduled = rated.filter((row) => row.rate?.pending.availableAt).length;
  return (
    <section
      className="panel settings-panel protocol-fees"
      aria-label={t("Protocol fees")}
    >
      <div className="panel-heading">
        <div className="protocol-fees-title">
          <h2>{t("Protocol fees")}</h2>
          <span className="tag">
            {config.preview ? t("Launch preview") : t("Onchain policy")}
          </span>
        </div>
        {onViewPool && (
          <button
            type="button"
            className="button secondary protocol-fees-pool"
            onClick={onViewPool}
          >
            {t("View pool")} <ArrowRight size={15} />
          </button>
        )}
      </div>
      {error && (
        <p role="status" className="fine-print">
          {say(error)}
        </p>
      )}
      <dl className="protocol-fees-summary">
        {rated.map(({ label, rate, payer }) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>
              {rate
                ? rate.bps === 0 || !payer
                  ? say(feeText(rate.bps))
                  : `${feePercent(rate.bps)} · ${payer}`
                : value
                  ? "—"
                  : error
                    ? t("Unavailable")
                    : t("Loading…")}
            </dd>
          </div>
        ))}
        {unpriced.map((label) => (
          <div key={label}>
            {" "}
            <dt>{say(label)}</dt>
            <dd>{t("No protocol fee")}</dd>
          </div>
        ))}
      </dl>
      <p className="fine-print">
        {t(
          "The only protocol fees are on trades, and each is read from its contract. A swap or limit-order fill's fee is paid by the solver, on top of what you receive. Network and intent service costs are separate.",
        )}
      </p>
      <details className="protocol-fee-details">
        <summary>
          {scheduled > 0
            ? t("Caps, scheduled changes & policy · {scheduled} scheduled", {
                scheduled,
              })
            : t("Caps, scheduled changes & policy")}
        </summary>
        <div className="protocol-fees-table">
          <table>
            <thead>
              <tr>
                <th>{t("Fee")}</th>
                <th>{t("Current")}</th>
                <th>{t("Hard cap")}</th>
                <th>{t("Scheduled change")}</th>
              </tr>
            </thead>
            <tbody>
              {rated.map(({ label, rate }) => (
                <tr key={label}>
                  <th scope="row">{label}</th>
                  <td data-label={t("Current")}>
                    {rate
                      ? say(feeText(rate.bps))
                      : value
                        ? "—"
                        : error
                          ? t("Unavailable")
                          : t("Loading…")}
                  </td>
                  <td data-label={t("Hard cap")}>
                    {rate ? feePercent(rate.cap) : "—"}
                  </td>
                  <td data-label={t("Scheduled change")}>
                    {rate ? scheduledText(rate) : "—"}
                  </td>
                </tr>
              ))}
              {unpriced.map((label) => (
                <tr key={label}>
                  {" "}
                  <th scope="row">{say(label)}</th>
                  <td data-label={t("Current")}>0%</td>
                  <td data-label={t("Hard cap")}>{t("No fee parameter")}</td>
                  <td data-label={t("Scheduled change")}>
                    {t("Cannot be enabled")}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="fine-print">
          {t(
            "Deposits, withdrawals, position conversions, private sends, claims and reclaims have no protocol fee parameter, so no fee can ever be set on them. Earned Aave yield carries no protocol fee either.",
          )}
        </p>
        <p className="fine-print">
          {t(
            "Every protocol fee launches at 0% and its contract caps it at 0.25%. An increase needs 14 days' notice; a decrease applies at once.",
          )}
        </p>
        <p className="fine-print">
          {t(
            "Fees go to the pool manager, a multisig. Its policy is to spend them on activity inside the pool, such as covering users' costs. More independent users can improve privacy; a transaction count alone doesn't measure it.",
          )}
        </p>
      </details>
    </section>
  );
}
