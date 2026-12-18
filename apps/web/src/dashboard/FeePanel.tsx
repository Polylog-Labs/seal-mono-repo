import { useMemo, useState } from "react";
import { ChartNoAxesColumn, FileUp } from "lucide-react";
import { plural, t } from "../../../shared/i18n/core";
import { InfoTooltip } from "../components/InfoTooltip";
import { formatUtcDateTime } from "../date-time";
import { formatTokenAmount } from "../token-amount";
import { BarChart, ChartSkeleton, PeriodPicker, exact } from "./BarChart";
import { DashboardSelect, Skeleton } from "./DashboardFrame";
import type { Range } from "./ranges";
import type { SealPoolDeployment } from "../types";
import type { History } from "./history";
import {
  earnedFees,
  feeBuckets,
  feeSeries,
  type FeeLedger,
  type Series,
} from "./fees";

const unit = (series: Series) =>
  series.shares
    ? t("{symbol} Aave shares", { symbol: series.position.symbol })
    : series.position.symbol;

function FeeChart({
  series,
  time,
  range,
  privateFees,
}: {
  series: Series;
  time: number;
  range: Range;
  privateFees: boolean;
}) {
  const buckets = feeBuckets(series.days, time, range);
  const total = buckets.reduce((sum, b) => sum + b.amount, 0n);
  const notes = buckets.reduce((sum, b) => sum + b.notes, 0n);
  const decimals = series.position.decimals + (series.shares ? 6 : 0);
  const amount = (value: bigint) => exact(value, decimals);
  const display = formatTokenAmount(
    total,
    decimals,
    series.shares ? "shares" : series.position.symbol,
    "nearest",
  );
  return (
    <>
      <div className="dashboard-total">
        {display} <span>{unit(series)}</span>{" "}
        {amount(total) !== display && (
          <InfoTooltip label={t("Fees earned")}>
            {amount(total)} {unit(series)}
          </InfoTooltip>
        )}
      </div>
      {privateFees && (
        <p className="dashboard-split">
          <span>
            {t("Public fees")} <b>{amount(total - notes)}</b>
          </span>
          <span>
            {t("Private fee notes")} <b>{amount(notes)}</b>
          </span>
        </p>
      )}
      <BarChart
        title={t("Fees earned in UTC")}
        decimals={decimals}
        buckets={buckets.map((b) => ({ ...b, secondary: b.notes }))}
        format={(value) => amount(value) + " " + unit(series)}
        empty={t("No fees in this period.")}
      />
    </>
  );
}

export function FeePanel({
  seal,
  checking,
  history,
  executor,
  ledger,
  loading,
  failed,
  onImport,
}: {
  seal?: SealPoolDeployment;
  checking: boolean;
  history?: History;
  executor?: string;
  ledger?: FeeLedger;
  loading: boolean;
  failed: boolean;
  onImport: () => void;
}) {
  const [chosen, setChosen] = useState("");
  const [range, setRange] = useState<Range>(7);
  const { series, unmatched } = useMemo(() => {
    if (!seal || !history || !executor)
      return { series: new Map<string, Series>(), unmatched: 0 };
    const { fees, unmatched } = earnedFees(history, executor, ledger);
    return { series: feeSeries(fees, history.days, seal.positions), unmatched };
  }, [executor, history, ledger, seal]);
  const id = series.has(chosen) ? chosen : series.keys().next().value;
  const line = id && series.get(id);
  const pending = !failed && (checking || (!history && loading));
  return (
    <section
      className="dashboard-card maker-fees"
      aria-labelledby="maker-fees"
      aria-busy={pending}
    >
      <header>
        <h2 id="maker-fees">{t("Fees earned")}</h2>
        <PeriodPicker
          range={range}
          setRange={setRange}
          time={history?.view.time}
        />
      </header>
      {pending ? (
        <>
          <div className="dashboard-total">
            <Skeleton />
          </div>
          <ChartSkeleton />
        </>
      ) : line && history ? (
        <>
          {series.size > 1 && (
            <DashboardSelect
              value={id}
              aria-label={t("Fee asset")}
              onChange={(e) => setChosen(e.target.value)}
            >
              {[...series].map(([key, row]) => (
                <option key={key} value={key}>
                  {unit(row)}
                </option>
              ))}
            </DashboardSelect>
          )}
          <FeeChart
            key={id + (typeof range === "object" ? range.day : range)}
            series={line}
            time={history.view.time}
            range={range}
            privateFees={!!ledger}
          />
        </>
      ) : (
        <div className="dashboard-empty">
          <ChartNoAxesColumn size={38} />
          {failed
            ? t("Pool history unavailable")
            : !executor
              ? t("Select a relayer or executor to see fees.")
              : history
                ? t("No fees recorded for this executor.")
                : t("Waiting for pool history…")}
        </div>
      )}
      <p>
        {t(
          "Gross fees before gas costs, excluding RFQ spreads. Dates are UTC.",
        )}
      </p>
      <footer>
        <p>
          {ledger
            ? t("Fee notes exported {time}", {
                time: formatUtcDateTime(ledger.exportedAt / 1000),
              })
            : t(
                "Public fees only. Add the relayer’s private fee notes to include transfers and consolidations.",
              )}
        </p>
        <button
          type="button"
          className="button secondary"
          onClick={onImport}
          disabled={!executor || !history || loading || failed}
        >
          <FileUp size={16} />{" "}
          {ledger ? t("Update fee notes") : t("Import fee notes")}
        </button>
      </footer>
      {unmatched > 0 && (
        <p role="alert">
          {plural(
            unmatched,
            "# fee note did not match a settled output and was excluded.",
            "# fee notes did not match settled outputs and were excluded.",
          )}
        </p>
      )}
    </section>
  );
}
