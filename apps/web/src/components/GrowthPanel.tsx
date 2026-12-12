import { FinancialValue } from "./FinancialValue";
import { TrendingUp } from "lucide-react";
import { GrowthChart } from "../GrowthChart";
import { apyFromApr, forecast, money } from "../math";
import { en, plural, say, t } from "../../../shared/i18n/core";
export function GrowthPanel({
  principal,
  apr,
  years,
  onYearsChange,
  monthly,
  onMonthlyChange,
  hidden = false,
  onReveal,
  locked = false,
  demo = false,
  testnet = false,
  netApy,
  yieldDescription = en("Variable net portfolio yield"),
  valuationUnavailable = false,
  positions,
  loading = false,
}: {
  loading?: boolean;
  principal: number;
  apr?: number;
  years: number;
  onYearsChange: (value: number) => void;
  monthly: number;
  onMonthlyChange: (value: number) => void;
  hidden?: boolean;
  onReveal: () => void;
  locked?: boolean;
  demo?: boolean;
  testnet?: boolean;
  netApy?: number;
  yieldDescription?: string;
  valuationUnavailable?: boolean;
  positions?: { principal: number; apr: number }[];
}) {
  const projection = forecast(principal, apr || 0, years, monthly, positions);
  const annualYield =
    apr === undefined
      ? undefined
      : `${((netApy ?? apyFromApr(apr)) * 100).toFixed(2)}%`;
  return (
    <section className="panel growth-panel" aria-label={t("Projected balance")}>
      <div className="panel-heading">
        <h2>{t("Projected balance")}</h2>
        <TrendingUp className="muted-icon" size={23} aria-hidden="true" />
      </div>
      <div className="projection-heading">
        <span className="muted">
          {years < 1
            ? plural(years * 12, "In # month", "In # months")
            : plural(years, "In # year", "In # years")}
        </span>
        <div className="projection-value">
          <FinancialValue
            loading={loading}
            hidden={hidden}
            available={apr !== undefined}
          >
            {money(projection.balance)}
          </FinancialValue>
        </div>
      </div>
      <dl className="growth-stats">
        <div>
          <dt>{demo ? t("Example contributions") : t("Your contributions")}</dt>
          <dd className="growth-stat-value">
            <FinancialValue
              loading={loading}
              hidden={hidden}
              available={apr !== undefined}
            >
              {money(projection.contributed)}
            </FinancialValue>
          </dd>
          <dd>
            {demo
              ? t("Demo balance + monthly additions")
              : t("Starting balance + monthly additions")}
          </dd>
        </div>
        <div>
          <dt>{t("Projected growth")}</dt>
          <dd
            className={`growth-stat-value${projection.interest > 0 && apr !== undefined && !hidden && !loading ? " positive-text" : ""}`}
          >
            <FinancialValue
              loading={loading}
              hidden={hidden}
              available={apr !== undefined}
            >
              {projection.interest > 0 ? "+" : ""}
              {money(projection.interest)}
            </FinancialValue>
          </dd>
          <dd>{t("At the current net APY")}</dd>
        </div>
        <div>
          <dt>{t("Current annual yield")}</dt>
          <dd className="growth-stat-value">
            <FinancialValue
              loading={loading}
              available={annualYield !== undefined}
            >
              {annualYield}
            </FinancialValue>
          </dd>
          <dd>{say(yieldDescription)}</dd>
        </div>
      </dl>
      {loading && !hidden ? (
        <div className="history-placeholder" role="status">
          <span className="visually-hidden">{t("Loading projection")}</span>
          <span className="balance-skeleton history-chart-skeleton" />
        </div>
      ) : apr === undefined && !hidden ? (
        <div className="chart-unavailable">
          <TrendingUp size={28} />
          <strong>
            {valuationUnavailable
              ? t("Waiting for current USD prices")
              : t("Waiting for the current supply rate")}
          </strong>
          <p>
            {valuationUnavailable
              ? t("Your projection will appear when prices are available.")
              : t("Your projection will appear when rates are available.")}
          </p>
        </div>
      ) : (
        <GrowthChart
          principal={principal}
          apr={apr || 0}
          years={years}
          monthly={monthly}
          hidden={hidden}
          onReveal={onReveal}
          locked={locked}
          positions={positions}
        />
      )}
      <div className="projection-chart-footer">
        <div className="chart-legend">
          <span>
            <i />
            {t("Your projected balance")}
          </span>
          <span>
            <i className="dashed" />
            {t("Your contributions")}
          </span>
        </div>
        <div
          className="segmented"
          role="group"
          aria-label={t("Projection duration")}
        >
          {[0.5, 1, 3].map((value) => (
            <button
              key={value}
              className={years === value ? "selected" : ""}
              aria-pressed={years === value}
              onClick={() => onYearsChange(value)}
            >
              {value === 0.5 ? t("6M") : t("{years}Y", { years: value })}
            </button>
          ))}
        </div>
      </div>
      <div className="contribution-controls">
        <label htmlFor="monthly-contribution">
          {t("Monthly contribution")}
        </label>
        <div className="contribution-amount">
          <span>$</span>
          <input
            id="monthly-contribution"
            type="number"
            inputMode="numeric"
            enterKeyHint="done"
            min="0"
            max="1000000"
            step="50"
            value={monthly}
            onChange={(event) => {
              const value = Number(event.target.value);
              onMonthlyChange(
                Number.isFinite(value)
                  ? Math.min(1000000, Math.max(0, value))
                  : 0,
              );
            }}
          />
          <span>{t("/ month")}</span>
        </div>
        <div
          className="contribution-presets"
          role="group"
          aria-label={t("Monthly contribution presets")}
        >
          {[0, 100, 500, 1000].map((value) => (
            <button
              key={value}
              aria-pressed={monthly === value}
              onClick={() => onMonthlyChange(value)}
            >
              {value === 0 ? t("None") : money(value, 0)}
            </button>
          ))}
        </div>
      </div>
      <p className="fine-print">
        {demo && `${t("Demo balance.")} `}
        {loading
          ? t("Loading the current supply rate.")
          : apr === undefined
            ? t("Supply rate unavailable.")
            : testnet
              ? t("Testnet illustration only.")
              : ""}{" "}
        {t("Rates vary. USD prices are held constant in this projection.")}
      </p>
    </section>
  );
}
