import { useMemo, useState } from "react";
import { Fuel, Layers, RefreshCw, Server } from "lucide-react";
import {
  DEFAULT_RELAYER_MARKUP_BPS,
  MEASURED,
  MEASURED_GAS_ALLOWANCE_BPS,
  appReadsMainnet,
  formatEth,
  formatGwei,
  formatMarkup,
  formatUsd,
  gasRows,
  gasStationRpcs,
  operatorFee,
  priceRows,
  type BaseFees,
  type EthereumFees,
  type RelayerMarkup,
} from "../../gas-station/gas-station";
import { useGasLevel, type GasLevel } from "../../gas-level";
import { FeeCard } from "./FeeCard";
import { GasPriceTable, type GasTokenSelection } from "./GasPriceTable";
import { GasLevelNotice } from "../GasLevelNotice";
import { useGasStationMarket } from "./use-gas-station-market";
import type { Reading } from "../../gas-station/fee-reading";
import type { PriceSource } from "../../price-preferences";
import type { Config } from "../../types";
import { dateLocale, en, say, t } from "../../../../shared/i18n/core";
import "../status/status.css";
import "./gas-station.css";

/** Fee tokens: USDC first, then the deployment's other tokens. */
function feeTokens(config: Pick<Config, "tokens">) {
  const tokens = new Map<string, number>([["USDC", 6]]);
  for (const token of config.tokens) tokens.set(token.symbol, token.decimals);
  if (!tokens.has("WETH")) tokens.set("WETH", 18);
  return [...tokens].map(([symbol, decimals]) => ({ symbol, decimals }));
}

/**
 * What SEAL actions cost to execute now on Ethereum mainnet and on Base, from measured gas and
 * live fees. Always mainnet and Base, whichever network the app is on.
 */
export function GasStationPage({ config }: { config: Config }) {
  const urls = useMemo(
    () => gasStationRpcs(config),
    [config.chainId, config.local, config.rpcUrl],
  );
  const tokens = useMemo(() => feeTokens(config), [config.tokens]);
  const { reads, source, usdOf } = useGasStationMarket(
    { ethereum: urls.ethereum.url, base: urls.base.url },
    tokens.map((token) => token.symbol),
    config.relayerUrl,
  );
  const [symbol, setSymbol] = useState("USDC");
  const ethUsd = usdOf("WETH");
  const chosen = tokens.find((token) => token.symbol === symbol) ?? tokens[0];
  const gasLevel = useGasLevel();
  return (
    <GasStationView
      ethereum={
        reads.ethereum.state === "ok"
          ? { ...reads.ethereum, value: reads.ethereum.value.fees }
          : reads.ethereum
      }
      base={reads.base}
      relayer={reads.relayer}
      relayerConfigured={Boolean(config.relayerUrl)}
      ethUsd={ethUsd}
      priceSource={source}
      token={{ ...chosen, usd: usdOf(chosen.symbol) }}
      usdc={{ symbol: "USDC", decimals: 6, usd: usdOf("USDC") }}
      tokens={tokens.map((token) => token.symbol)}
      onToken={setSymbol}
      testnet={!appReadsMainnet(config)}
      hosts={{
        ethereum:
          urls.ethereum.source === "app"
            ? en("your RPC")
            : hostOf(urls.ethereum.url),
        base: hostOf(urls.base.url),
      }}
      updatedAt={reads.updatedAt}
      refreshing={reads.refreshing}
      refresh={reads.refresh}
      gasLevel={gasLevel}
    />
  );
}
const hostOf = (url: string) => {
  try {
    return new URL(url, location.href).host;
  } catch {
    return url;
  }
};

export interface GasStationViewProps extends GasTokenSelection {
  ethereum: Reading<EthereumFees>;
  base: Reading<BaseFees>;
  /** Undefined until the first `/relay/info` read finishes. */
  relayer?: RelayerMarkup;
  relayerConfigured: boolean;
  ethUsd?: number;
  priceSource: PriceSource;
  testnet: boolean;
  hosts: { ethereum: string; base: string };
  updatedAt?: number;
  refreshing: boolean;
  refresh: () => void;
  /** Ethereum's next base fee beside its 30-day median (the relayer's): a line when over 20% above. */
  gasLevel?: GasLevel;
}

/** The page itself, from reads already made: every row of measured-gas.json's table. */
export function GasStationView(props: GasStationViewProps) {
  const { ethereum, base, relayer, token, usdc, ethUsd } = props;
  const markup = relayer?.markup ?? (() => DEFAULT_RELAYER_MARKUP_BPS);
  const fees = {
    ethereum: ethereum.state === "ok" ? ethereum.value : undefined,
    base: base.state === "ok" ? base.value : undefined,
  };
  const minimumProfitWei = relayer?.minimumProfitWei ?? 0n;
  const rows = priceRows({ ...fees, ethUsd, token, markup, minimumProfitWei });
  const inUsdc =
    token.symbol === "USDC"
      ? undefined
      : priceRows({
          ...fees,
          ethUsd,
          token: usdc,
          markup,
          minimumProfitWei,
        });
  const markups = [
    ...new Set(rows.flatMap((row) => (row.relay ? [row.relay.markupBps] : []))),
  ];
  const uniform = markups.length === 1 ? markups[0] : undefined;
  const markupKnown = relayer?.advertised ?? false;
  const priceLabel = props.priceSource === "onchain" ? "Chainlink" : "Binance";
  const sendRow = gasRows().find((row) => row.id === "send")!;
  const l1Example =
    fees.base?.l1Fees[
      `${sendRow.gas.calldata.bytes}:${sendRow.gas.calldata.zero}`
    ];
  return (
    <div className="status-page gas-station">
      <header className="status-header">
        <div>
          <h2>{t("Gas station")}</h2>
          <p className="gas-lede">
            {t(
              "What SEAL actions cost to execute now on Ethereum and on Base.",
            )}
          </p>
        </div>
        <button
          type="button"
          className="button secondary status-refresh"
          onClick={props.refresh}
          disabled={props.refreshing}
        >
          <RefreshCw size={15} aria-hidden="true" />
          {props.updatedAt
            ? t("Updated {time}", {
                time: new Date(props.updatedAt).toLocaleTimeString(
                  dateLocale(),
                ),
              })
            : t("Refresh")}
        </button>
      </header>
      {props.testnet && (
        <p className="gas-note">
          {t(
            "This app is on a test network. These are Ethereum mainnet and Base prices.",
          )}
        </p>
      )}
      <GasLevelNotice level={props.gasLevel} />

      <section className="status-grid" aria-label={t("Network fees")}>
        <FeeCard
          icon={<Fuel size={18} />}
          title={t("Ethereum")}
          reading={ethereum}
          rows={
            fees.ethereum && [
              [t("Base fee · next block"), formatGwei(fees.ethereum.baseFee)],
              [t("Priority fee"), formatGwei(fees.ethereum.priorityFee)],
              [t("Total"), formatGwei(fees.ethereum.price)],
              [
                t("ETH price"),
                ethUsd
                  ? `${formatUsd(ethUsd, "price")} · ${priceLabel}`
                  : t("Unavailable"),
              ],
            ]
          }
        />
        <FeeCard
          icon={<Layers size={18} />}
          title={t("Base")}
          reading={base}
          rows={
            fees.base && [
              [t("L2 gas price"), formatGwei(fees.base.gasPrice)],
              [
                t("L1 data fee · one send"),
                l1Example === undefined
                  ? t("Unavailable")
                  : formatEth(l1Example),
              ],
              [
                t("Operator fee · one send"),
                formatEth(operatorFee(sendRow.gas.gas, fees.base)),
              ],
            ]
          }
        />
        <article
          className={`panel status-card is-${!relayer ? "unknown" : markupKnown ? "good" : "warn"}`}
        >
          <header>
            <span className="status-card-icon" aria-hidden="true">
              <Server size={18} />
            </span>
            <h3>{t("Relayer markup")}</h3>
            <span className="status-state">
              <span className="status-dot" />
              {!relayer
                ? t("Checking")
                : uniform !== undefined
                  ? formatMarkup(uniform)
                  : t("Per action")}
            </span>
          </header>
          <p className="gas-card-copy">
            {!relayer
              ? t("Reading the relayer's pricing…")
              : markupKnown
                ? props.relayerConfigured
                  ? uniform !== undefined
                    ? t(
                        "Advertised by your relayer: its fee is the gas it pays plus {markup}.",
                        { markup: formatMarkup(uniform) },
                      )
                    : t(
                        "Advertised by your relayer: its fee is the gas it pays plus a markup per action.",
                      )
                  : uniform !== undefined
                    ? t(
                        "Advertised by the relayer: its fee is the gas it pays plus {markup}.",
                        { markup: formatMarkup(uniform) },
                      )
                    : t(
                        "Advertised by the relayer: its fee is the gas it pays plus a markup per action.",
                      )
                : props.relayerConfigured
                  ? t(
                      "Not advertised: relayer's markup unavailable, assuming {markup}.",
                      { markup: formatMarkup(DEFAULT_RELAYER_MARKUP_BPS) },
                    )
                  : t(
                      "No relayer configured: relayer's markup unavailable, assuming {markup}.",
                      { markup: formatMarkup(DEFAULT_RELAYER_MARKUP_BPS) },
                    )}
          </p>
        </article>
      </section>

      <GasPriceTable
        fees={fees}
        token={token}
        usdc={usdc}
        rows={rows}
        inUsdc={inUsdc}
        uniform={uniform}
        tokens={props.tokens}
        onToken={props.onToken}
      />

      <section className="gas-copy" aria-label={t("About these numbers")}>
        <p>
          {t(
            "Costs are estimates for typical transactions; the review screen simulates your exact transaction.",
          )}
        </p>
        <p>
          {t(
            "When a relayer submits for you, it pays the gas and the relay fee covers it: gas × price, with the gas taken {allowance} above the measurement (real tokens, Aave and a deeper note tree use more), plus a share of claiming its fee note (one eight-note combine ÷ {batch}) where it is paid with one, plus its markup, converted at the {source} price and rounded up. Without a relayer, you pay the Ethereum or Base cost in ETH.",
            {
              allowance: formatMarkup(MEASURED_GAS_ALLOWANCE_BPS - 10_000),
              batch: MEASURED.claimBatch,
              source: priceLabel,
            },
          )}
        </p>
        <p>
          {t(
            "Gas is measured from real-proof transactions on this release's contracts. Each private action is one proof transaction, so they cost about the same; a claim is priced as a transfer. Base runs the same contracts, so its gas is the same.",
          )}
        </p>
        <p>
          {props.priceSource === "binance"
            ? t(
                "This page reads public data only, but the RPC providers ({ethereum} and {base}), Binance and the relayer see these requests and your IP address.",
                { ethereum: say(props.hosts.ethereum), base: props.hosts.base },
              )
            : t(
                "This page reads public data only, but the RPC providers ({ethereum} and {base}) and the relayer see these requests and your IP address.",
                { ethereum: say(props.hosts.ethereum), base: props.hosts.base },
              )}
        </p>
      </section>
    </div>
  );
}
