import { useState } from "react";
import {
  Activity,
  BookOpen,
  FileText,
  Fuel,
  Layers,
  Radio,
  Server,
} from "lucide-react";
import { t } from "../../../shared/i18n/core";
import { ASSETS, type TokenSymbol } from "../assets";
import { GasPriceTable } from "../components/gas-station/GasStationPage";
import { StatusCard } from "../components/status/StatusPage";
import { RelayDirectory } from "../components/RelayersPage";
import { AmlReportTable } from "../components/AmlExplainer";
import {
  baseShapes,
  calldataKey,
  DEFAULT_RELAYER_MARKUP_BPS,
  formatEth,
  formatGwei,
  formatMarkup,
  priceRows,
} from "../gas-station/gas-station";
import { ActivityView } from "./ActivityView";
import type { DemoState } from "./demo";
import { DEMO_USD_PRICES } from "./markets";
import "../components/statements.css";

// The readings are illustrative. Only the presentation and fee calculations
// are shared with the live pages. No provider, relayer or account key here.
const ethereum = {
  block: 0,
  baseFee: 4_000_000_000n,
  priorityFee: 1_000_000_000n,
  price: 5_000_000_000n,
};
const base = {
  block: 0,
  gasPrice: 6_000_000n,
  l1Fees: Object.fromEntries(
    baseShapes().map((shape) => [
      calldataKey(shape),
      BigInt(shape.bytes) * 2_000_000n,
    ]),
  ),
  operator: { constant: 0n, perMillion: 0n },
};
const markup = DEFAULT_RELAYER_MARKUP_BPS;
const primary = "relay.example";
const feeToken = (symbol: TokenSymbol) => ({
  symbol,
  decimals: ASSETS[symbol].decimals,
  usd: Number(DEMO_USD_PRICES[symbol]),
});

function SandboxGas({ symbols }: { symbols: TokenSymbol[] }) {
  const [chosen, setChosen] = useState("USDC");
  const token = feeToken(symbols.find((symbol) => symbol === chosen) ?? "USDC");
  const usdc = feeToken("USDC");
  const pricing = {
    ethereum,
    base,
    ethUsd: Number(DEMO_USD_PRICES.ETH),
    markup: () => markup,
  };
  return (
    <div className="status-page gas-station">
      <header className="status-header">
        <div>
          <h2>{t("Gas station")}</h2>
          <p className="gas-lede">
            {t(
              "Compare example fees on Ethereum and Base. No funds are spent.",
            )}
          </p>
        </div>
        <span className="example-tag">{t("Demo")}</span>
      </header>
      <section className="status-grid" aria-label={t("Network fees")}>
        <StatusCard
          icon={<Fuel size={18} />}
          title={t("Ethereum")}
          tone="unknown"
          state={t("Demo")}
          rows={[
            [t("Base fee · next block"), formatGwei(ethereum.baseFee)],
            [t("Priority fee"), formatGwei(ethereum.priorityFee)],
            [t("Total"), formatGwei(ethereum.price)],
          ]}
        />
        <StatusCard
          icon={<Layers size={18} />}
          title={t("Base")}
          tone="unknown"
          state={t("Demo")}
          rows={[
            [t("L2 gas price"), formatGwei(base.gasPrice)],
            [t("Operator fee · one send"), formatEth(base.operator.constant)],
          ]}
        />
        <StatusCard
          icon={<Server size={18} />}
          title={t("Relayer")}
          tone="unknown"
          state={t("Demo")}
          rows={[
            [t("Relayer markup"), formatMarkup(markup)],
            [t("Relayer fee token"), token.symbol],
          ]}
        />
      </section>
      <GasPriceTable
        demo
        fees={{ ethereum, base }}
        rows={priceRows({ ...pricing, token })}
        uniform={markup}
        inUsdc={
          token.symbol === "USDC"
            ? undefined
            : priceRows({ ...pricing, token: usdc })
        }
        tokens={symbols}
        token={token}
        usdc={usdc}
        onToken={setChosen}
      />
    </div>
  );
}

type Props = {
  page: "aml" | "status" | "gas" | "relayers";
  account: DemoState;
  symbols: TokenSymbol[];
  hidden: boolean;
  onDeposit: () => void;
};

function SandboxReport({
  account,
  hidden,
  onDeposit,
}: Pick<Props, "account" | "hidden" | "onDeposit">) {
  const [depositsOnly, setDepositsOnly] = useState(false);
  const activity = depositsOnly
    ? account.activity.filter(({ kind }) => kind === "deposit")
    : account.activity;
  return (
    <div className="aml-page" data-account="open">
      <header className="aml-page-header">
        <h2>{t("Proof of funds")}</h2>
        <p>
          {t(
            "This preview uses demo activity. It can’t be signed or used as proof of funds.",
          )}
        </p>
      </header>
      <div className="report-generator">
        <section className="panel aml-generate" aria-labelledby="demo-scope">
          <div className="aml-card-head">
            <span className="aml-card-icon">
              <FileText size={20} aria-hidden="true" />
            </span>
            <h3 id="demo-scope">{t("Report preview")}</h3>
          </div>
          <fieldset className="report-scope">
            <legend>{t("What to include")}</legend>
            <div className="report-choices">
              {[false, true].map((deposits) => (
                <label
                  key={String(deposits)}
                  className="report-choice"
                  data-selected={deposits === depositsOnly || undefined}
                >
                  <input
                    name="report-scope"
                    type="radio"
                    checked={deposits === depositsOnly}
                    onChange={() => setDepositsOnly(deposits)}
                  />
                  <span>
                    <strong>
                      {deposits ? t("Deposits") : t("All activity")}
                    </strong>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
        </section>
        <section className="panel aml-verify" aria-labelledby="demo-activity">
          <div className="aml-card-head">
            <h3 id="demo-activity">
              {t("Activity")} <small className="example-tag">{t("Demo")}</small>
            </h3>
          </div>
          <ActivityView
            activity={activity}
            contacts={account.contacts}
            hidden={hidden}
            onDeposit={onDeposit}
          />
        </section>
      </div>
      <section className="aml-explainer" aria-labelledby="aml-what">
        <h3 id="aml-what">{t("What a report is")}</h3>
        <AmlReportTable headingId="aml-what" />
      </section>
    </div>
  );
}

export default function SandboxServices(props: Props) {
  const { page, account } = props;
  if (page === "gas") return <SandboxGas symbols={props.symbols} />;
  if (page === "aml") return <SandboxReport {...props} />;
  const orders = account.orders ?? [];
  const open = orders.filter(({ status }) => status === "open").length;
  const filled = orders.filter(({ status }) => status === "filled").length;
  const example = t("Sandbox data only. Live services aren’t contacted.");
  if (page === "relayers")
    return (
      <RelayDirectory
        example={example}
        rows={[primary, "fallback.example"].map((url, index) => ({
          url,
          primary: index === 0,
          status: t("Demo"),
          stats: (
            <>
              <td data-label={t("zkIntents filled")}>
                {index === 0 ? filled : 0}
              </td>
              <td data-label={t("Open orders")}>{index === 0 ? open : 0}</td>
              <td data-label={t("Gas markup")}>{formatMarkup(markup)}</td>
            </>
          ),
        }))}
      />
    );
  return (
    <div className="status-page">
      <header className="status-header">
        <div>
          <h2>{t("SEAL status")}</h2>
          <p>{example}</p>
        </div>
        <span className="example-tag">{t("Demo")}</span>
      </header>
      <section className="status-grid" aria-label={t("Service health")}>
        <StatusCard
          icon={<Radio size={18} />}
          title={t("Relayer")}
          tone="unknown"
          state={t("Demo")}
          rows={[
            [t("Endpoint"), primary],
            [t("Mode"), t("Sandbox")],
            [t("Gas markup"), formatMarkup(markup)],
          ]}
        />
        <StatusCard
          icon={<BookOpen size={18} />}
          title={t("Order book")}
          tone="unknown"
          state={t("Demo")}
          rows={[
            [t("Open orders"), open],
            [t("zkIntents filled"), filled],
          ]}
        />
        <StatusCard
          icon={<Activity size={18} />}
          title={t("Activity")}
          tone="unknown"
          state={t("Demo")}
          rows={[
            [
              t("Deposits"),
              account.activity.filter(({ kind }) => kind === "deposit").length,
            ],
            [
              t("Transfers"),
              account.activity.filter(
                ({ kind }) => kind === "send" || kind === "receive",
              ).length,
            ],
            [
              t("Swaps"),
              account.activity.filter(({ kind }) => kind === "swap").length,
            ],
          ]}
        />
      </section>
    </div>
  );
}
