import type { ReactNode } from "react";
import { ArrowRight } from "lucide-react";
import type {
  FeeRate,
  ProtocolFeeSnapshot,
} from "@seal-pool/sdk/protocol-fees";
import type { Config } from "../types";
import {
  feeContracts,
  feePercent,
  feeText,
  useProtocolFees,
} from "../fee-policy";
import { SettingsDashboardLink } from "./SettingsPage";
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
  /** The sandbox has its own Pool page and no public history. */
  onViewPool?: () => void;
}) {
  const { value, error } = useProtocolFees(config);
  return (
    <ProtocolFeePolicy
      className="panel settings-panel"
      config={config}
      value={value}
      error={error}
    >
      {onViewPool ? (
        <button
          type="button"
          className="button secondary settings-dashboard-link"
          onClick={onViewPool}
        >
          {t("View pool")} <ArrowRight size={15} />
        </button>
      ) : (
        <SettingsDashboardLink path="/stats" />
      )}
    </ProtocolFeePolicy>
  );
}

/** Settings follows the latest policy. Pool stats supplies its displayed block's snapshot. */
export function ProtocolFeePolicy({
  className,
  config,
  value,
  error,
  loading,
  children,
}: {
  className: string;
  config?: Config;
  value?: ProtocolFeeSnapshot;
  error?: string;
  loading?: ReactNode;
  children?: ReactNode;
}) {
  const hasIntents =
    !config || config.preview || !!feeContracts(config).intentAdapter;
  const missing = value
    ? "—"
    : error
      ? t("Unavailable")
      : (loading ?? t("Loading…"));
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
      className={`${className} protocol-fees`}
      aria-label={t("Protocol fees")}
      aria-busy={!value && !error}
    >
      <div className="panel-heading">
        <div className="panel-title-group">
          <h2>{t("Protocol fees")}</h2>
          <span className="tag">
            {config?.preview ? t("Launch preview") : t("Onchain policy")}
          </span>
        </div>
        {children}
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
                : missing}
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
                    {rate ? say(feeText(rate.bps)) : missing}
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
