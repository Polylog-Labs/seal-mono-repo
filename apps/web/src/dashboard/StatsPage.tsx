import { useEffect, useMemo, useState } from "react";
import { ArrowLeftRight, Landmark, ShieldCheck } from "lucide-react";
import { plural, t } from "../../../shared/i18n/core";
import { InfoTooltip } from "../components/InfoTooltip";
import { ProtocolFeePolicy } from "../components/ProtocolFeesPanel";
import { TokenBadge } from "../components/TokenBadge";
import { feeReadError } from "../fee-policy";
import { money } from "../math";
import { commify } from "../number-format";
import type { Config } from "../types";
import { BarChart, ChartSkeleton, exact, PeriodPicker } from "./BarChart";
import {
  DashboardFrame,
  DashboardHeading,
  DashboardSelect,
  Skeleton,
  useDashboardHistory,
} from "./DashboardFrame";
import type { History } from "./history";
import type { Range } from "./ranges";
import {
  dollars,
  poolSnapshot,
  poolStats,
  volumeOf,
  type Snapshot,
} from "./stats";

function usd(value?: number) {
  return value === undefined
    ? "—"
    : value > 0 && value < 0.01
      ? "< $0.01"
      : money(value);
}

function useStats(config?: Config) {
  const scan = useDashboardHistory(config, "stats");
  const { history } = scan;
  const [read, setRead] = useState<{ history: History; snapshot?: Snapshot }>();
  useEffect(() => {
    if (!config || !history) return;
    let active = true;
    void poolSnapshot(config, history).then(
      (snapshot) => {
        if (active) setRead({ history, snapshot });
      },
      () => {
        if (active) setRead({ history });
      },
    );
    return () => {
      active = false;
    };
  }, [config, history]);

  // Show raw activity immediately on first load. On refresh, keep the last
  // block and its balances together until the replacement is ready.
  return {
    ...scan,
    history: read?.history ?? history,
    loading: scan.loading || history !== read?.history,
    ready: !!read,
    snapshot: read?.snapshot,
  };
}

function Summary({
  config,
  scan,
  range,
}: {
  config?: Config;
  scan: ReturnType<typeof useStats>;
  range: Range;
}) {
  const [metric, setMetric] = useState<"volume" | "actions">("volume");
  const [asset, setAsset] = useState("");
  const { history, snapshot, ready } = scan;
  const pending = !history && scan.loading;
  const pricing = !ready && scan.loading;
  const tokens = config?.tokens ?? [];
  const actionHelp = t(
    "Each private proof counts once, including both legs of an RFQ. One person can act many times, so this count cannot measure the size of your anonymity set.",
  );
  const stats = useMemo(
    () => config && history && poolStats(config.sealPool!, history, range),
    [config, history, range],
  );
  const total = stats?.total;
  const token = tokens.find((t) => t.symbol === asset);
  const tvl = snapshot && dollars(tokens, snapshot.balances, snapshot);
  const flow = (tally: typeof total) => {
    if (!snapshot || !tally || stats?.unlisted) return;
    const deposits = dollars(tokens, tally.deposits, snapshot);
    const withdrawals = dollars(tokens, tally.withdrawals, snapshot);
    if (deposits === undefined || withdrawals === undefined) return;
    return { deposits, withdrawals, total: deposits + withdrawals };
  };
  const volume = flow(total);
  const unit = token?.symbol ?? "USD";
  const bars = stats?.buckets.map((row) => {
    const { start, end } = row;
    if (metric === "actions")
      return { start, end, amount: BigInt(row.actions) };
    if (token)
      return {
        start,
        end,
        amount: volumeOf(row, token.symbol),
        secondary: row.withdrawals.get(token.symbol) ?? 0n,
      };
    // Convert reference prices to fixed units for the bar heights only.
    const amounts = flow(row);
    const deposits = BigInt(Math.round((amounts?.deposits ?? 0) * 1e8));
    const withdrawals = BigInt(Math.round((amounts?.withdrawals ?? 0) * 1e8));
    return {
      start,
      end,
      amount: deposits + withdrawals,
      secondary: withdrawals,
    };
  });
  const label = (amount: bigint) =>
    metric === "actions"
      ? plural(Number(amount), "# private action", "# private actions")
      : token
        ? exact(amount, token.decimals) + " " + token.symbol
        : usd(Number(amount) / 1e8);
  const part = (field: "deposits" | "withdrawals") => {
    if (pending || (!token && pricing)) return <Skeleton />;
    return token && total
      ? exact(total[field].get(token.symbol) ?? 0n, token.decimals) +
          " " +
          token.symbol
      : usd(volume?.[field]);
  };
  const chartPending = pending || (metric === "volume" && !token && pricing);
  return (
    <>
      <div className="stats-metrics">
        <section className="dashboard-card">
          <header>
            <h2>{t("Volume")}</h2>
            <ArrowLeftRight size={20} />
          </header>
          <strong className="dashboard-total" aria-busy={pricing}>
            {pricing ? <Skeleton /> : usd(volume?.total)}
          </strong>
          <p>{t("Deposits + withdrawals")}</p>
        </section>
        <section className="dashboard-card">
          <header>
            <h2>{t("Total value locked (TVL)")}</h2>
            <Landmark size={20} />
          </header>
          <strong className="dashboard-total" aria-busy={pricing}>
            {pricing ? <Skeleton /> : usd(tvl)}
          </strong>
          <p>{t("Current idle and Aave balances")}</p>
        </section>
        <section className="dashboard-card">
          <header>
            <h2>
              {t("Private actions")}{" "}
              <InfoTooltip label={t("How private actions are counted")}>
                {actionHelp}
              </InfoTooltip>
            </h2>
            <ShieldCheck size={20} />
          </header>
          <strong className="dashboard-total" aria-busy={pending}>
            {pending ? <Skeleton /> : total ? commify(total.actions) : "—"}
          </strong>
          <p>
            {pending ? (
              <Skeleton />
            ) : (
              total && (
                <>
                  {plural(
                    total.transactions,
                    "# pool transaction",
                    "# pool transactions",
                  )}
                  {config?.sealPool?.rfqAdapter && (
                    <>
                      {" · "}
                      {plural(total.fills, "# RFQ fill", "# RFQ fills")}
                    </>
                  )}
                </>
              )
            )}
          </p>
        </section>
      </div>
      {ready && (tvl === undefined || !volume) && (
        <p role="status" className="stats-notice">
          {t(
            "Some balances or prices are unavailable. Incomplete totals are hidden. Select an asset to see its volume.",
          )}
        </p>
      )}
      <section
        className="dashboard-card stats-history"
        aria-label={t("Pool activity")}
        aria-busy={chartPending}
      >
        <header>
          <div className="dashboard-period">
            <button
              type="button"
              aria-pressed={metric === "volume"}
              onClick={() => setMetric("volume")}
            >
              {t("Volume")}
            </button>
            <button
              type="button"
              aria-pressed={metric === "actions"}
              onClick={() => setMetric("actions")}
            >
              {t("Private actions")}
            </button>
          </div>
          {metric === "volume" && (
            <DashboardSelect
              aria-label={t("Volume asset")}
              disabled={!config}
              value={asset}
              onChange={(e) => setAsset(e.target.value)}
            >
              <option value="">{t("All assets · USD")}</option>
              {tokens.map((t) => (
                <option key={t.symbol} value={t.symbol}>
                  {t.symbol}
                </option>
              ))}
            </DashboardSelect>
          )}
        </header>
        {metric === "volume" && (
          <p className="dashboard-split">
            <span>
              {t("Deposits")} <b>{part("deposits")}</b>
            </span>
            <span>
              {t("Withdrawals")} <b>{part("withdrawals")}</b>
            </span>
          </p>
        )}
        {chartPending ? (
          <ChartSkeleton />
        ) : !bars ? (
          <p className="dashboard-empty">{t("Pool history unavailable")}</p>
        ) : metric === "volume" && !volume && !token ? (
          <p className="dashboard-empty">{t("USD volume unavailable")}</p>
        ) : (
          <BarChart
            key={
              metric + unit + (typeof range === "object" ? range.day : range)
            }
            title={metric === "volume" ? t("Volume") : t("Private actions")}
            decimals={metric === "actions" ? 0 : (token?.decimals ?? 8)}
            format={label}
            empty={t("No activity in this period.")}
            buckets={bars}
          />
        )}
        <p>
          {metric === "volume"
            ? t(
                "Public deposits and withdrawals at current reference prices. Private transfer and RFQ amounts are hidden. Dates are UTC.",
              )
            : actionHelp}
        </p>
      </section>
      <section
        className="dashboard-card dashboard-table stats-assets"
        aria-labelledby="stats-assets"
        aria-busy={pricing}
      >
        <header>
          <h2 id="stats-assets">{t("Deposits and withdrawals by asset")}</h2>
        </header>
        <table>
          <thead>
            <tr>
              <th>{t("Asset")}</th>
              <th>{t("Deposits")}</th>
              <th>{t("Withdrawals")}</th>
              <th>{t("Volume")}</th>
              <th>{t("Current TVL")}</th>
            </tr>
          </thead>
          <tbody>
            {(config?.tokens ?? Array.from({ length: 7 }, () => undefined)).map(
              (row, index) => {
                const amount = (value?: bigint, busy = pending) => {
                  if (busy) return <Skeleton />;
                  return row && value !== undefined
                    ? exact(value, row.decimals)
                    : "—";
                };
                const flows = row && total;
                return (
                  <tr key={row?.symbol ?? index}>
                    <th scope="row">
                      {row ? (
                        <span>
                          <TokenBadge symbol={row.symbol} small /> {row.symbol}
                        </span>
                      ) : (
                        <Skeleton />
                      )}
                    </th>
                    <td data-label={t("Deposits")}>
                      {amount(flows && (flows.deposits.get(row.symbol) ?? 0n))}
                    </td>
                    <td data-label={t("Withdrawals")}>
                      {amount(
                        flows && (flows.withdrawals.get(row.symbol) ?? 0n),
                      )}
                    </td>
                    <td data-label={t("Volume")}>
                      {amount(flows && volumeOf(flows, row.symbol))}
                    </td>
                    <td data-label={t("Current TVL")}>
                      {amount(
                        row && snapshot?.balances.get(row.symbol),
                        pricing,
                      )}
                    </td>
                  </tr>
                );
              },
            )}
          </tbody>
        </table>
        <p>
          {t(
            "Amounts are in each asset’s own units. Withdrawals include fees. Moves between vaults are excluded. TVL always uses the displayed block.",
          )}
        </p>
      </section>
    </>
  );
}

function Stats({ config }: { config?: Config }) {
  const scan = useStats(config);
  const [range, setRange] = useState<Range>("all");
  return (
    <>
      <DashboardHeading title={t("Pool stats")} scan={scan}>
        <PeriodPicker
          range={range}
          setRange={setRange}
          time={scan.history?.view.time}
        />
      </DashboardHeading>
      {(!config ||
        config.testAssets ||
        config.chainId === 11155111 ||
        config.local) && (
        <p className="stats-testnet">
          {config ? (
            t("Test network · USD values are for reference only.")
          ) : (
            <Skeleton />
          )}
        </p>
      )}
      <Summary config={config} scan={scan} range={range} />
      <ProtocolFeePolicy
        className="dashboard-card"
        config={config}
        value={scan.snapshot?.fees}
        error={
          !scan.snapshot?.fees && (scan.ready || !scan.loading)
            ? feeReadError
            : undefined
        }
        loading={<Skeleton />}
      />
    </>
  );
}

export default function StatsPage() {
  return <DashboardFrame Content={Stats} />;
}
