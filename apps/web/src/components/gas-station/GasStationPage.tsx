import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Fuel, Layers, RefreshCw, Server } from "lucide-react";
import {
  DEFAULT_RELAYER_MARKUP_BPS,
  GAS_STATION_POLL_MS,
  MEASURED,
  MEASURED_GAS_ALLOWANCE_BPS,
  appReadsMainnet,
  baseShapes,
  ethereumUsdFeeds,
  formatEth,
  formatGas,
  formatGwei,
  formatMarkup,
  formatToken,
  formatUsd,
  gasRows,
  gasStationRpcs,
  operatorFee,
  priceRows,
  readBaseFees,
  readEthereumFees,
  readRelayerMarkup,
  type BaseFees,
  type EthereumFees,
  type FeeToken,
  type PricedFee,
  type PricedRow,
  type RelayerMarkup,
} from "../../gas-station/gas-station";
import { useGasLevel, type GasLevel } from "../../gas-level";
import { GasLevelNotice } from "../GasLevelNotice";
import { useUsdPrices } from "../../prices";
import { usePriceSource, type PriceSource } from "../../price-preferences";
import type { Config } from "../../types";
import { dateLocale, en, say, t } from "../../../../shared/i18n/core";
import "../status/status.css";
import "./gas-station.css";

/** A live read: a value only while the last read succeeded, never a stale number. */
export type Reading<T> =
  | { state: "loading" }
  | { state: "ok"; value: T }
  | { state: "unavailable"; reason: string };
const reason = (error: unknown) =>
  error instanceof Error &&
  /RPC|Ethereum|Base|fee|block|chain/i.test(error.message)
    ? error.message
    : en("RPC unreachable");
/** Quotes older than this are not used to price anything. */
const PRICE_MAX_AGE = 15 * 60_000;

function useGasStationReads(
  urls: { ethereum: string; base: string },
  relayerUrl: string | undefined,
  feedSymbols: string[] | undefined,
) {
  const [ethereum, setEthereum] = useState<
    Reading<{ fees: EthereumFees; usd: Record<string, number> }>
  >({ state: "loading" });
  const [base, setBase] = useState<Reading<BaseFees>>({ state: "loading" });
  const [relayer, setRelayer] = useState<RelayerMarkup>();
  const [updatedAt, setUpdatedAt] = useState<number>();
  const [refreshing, setRefreshing] = useState(false);
  const running = useRef(false);
  const feeds = useMemo(
    () => (feedSymbols ? ethereumUsdFeeds(feedSymbols) : undefined),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [feedSymbols?.join()],
  );
  const refresh = useCallback(
    async (closed: () => boolean = () => false) => {
      if (running.current) return;
      running.current = true;
      setRefreshing(true);
      await Promise.all([
        // A failed refresh keeps the last good reading: a public RPC that refuses one request
        // should not blank a column that was fine two minutes ago.
        readEthereumFees(urls.ethereum, { feeds }).then(
          (value) => !closed() && setEthereum({ state: "ok", value }),
          (error) =>
            !closed() &&
            setEthereum((last) =>
              last.state === "ok"
                ? last
                : { state: "unavailable", reason: reason(error) },
            ),
        ),
        readBaseFees(urls.base, baseShapes()).then(
          (value) => !closed() && setBase({ state: "ok", value }),
          (error) =>
            !closed() &&
            setBase((last) =>
              last.state === "ok"
                ? last
                : { state: "unavailable", reason: reason(error) },
            ),
        ),
        readRelayerMarkup(relayerUrl).then(
          (value) => !closed() && setRelayer(value),
        ),
      ]);
      running.current = false;
      if (closed()) return;
      setUpdatedAt(Date.now());
      setRefreshing(false);
    },
    [urls.ethereum, urls.base, relayerUrl, feeds],
  );
  useEffect(() => {
    let closed = false;
    const isClosed = () => closed;
    void refresh(isClosed);
    const timer = setInterval(() => {
      if (!document.hidden) void refresh(isClosed);
    }, GAS_STATION_POLL_MS);
    return () => {
      closed = true;
      running.current = false;
      clearInterval(timer);
    };
  }, [refresh]);
  return {
    ethereum,
    base,
    relayer,
    updatedAt,
    refreshing,
    refresh: () => void refresh(),
  };
}

/** Fee tokens: USDC first, then the deployment's other tokens. */
function feeTokens(config: Pick<Config, "tokens">) {
  const tokens = new Map<string, number>([["USDC", 6]]);
  for (const token of config.tokens) tokens.set(token.symbol, token.decimals);
  if (!tokens.has("WETH")) tokens.set("WETH", 18);
  return [...tokens].map(([symbol, decimals]) => ({ symbol, decimals }));
}

/**
 * What SEAL actions cost to execute now on Ethereum mainnet and on Base, from measured gas and
 * live fees. Always mainnet and Base, whichever network the app is on. Polled every 12 seconds.
 */
export function GasStationPage({ config }: { config: Config }) {
  const urls = useMemo(
    () => gasStationRpcs(config),
    [config.chainId, config.local, config.rpcUrl],
  );
  const source = usePriceSource();
  const tokens = useMemo(() => feeTokens(config), [config.tokens]);
  const reads = useGasStationReads(
    { ethereum: urls.ethereum.url, base: urls.base.url },
    config.relayerUrl,
    source === "onchain" ? tokens.map((token) => token.symbol) : undefined,
  );
  // Binance and SEAL's cached feed in the default mode; nothing in on-chain mode, which reads
  // Chainlink on mainnet through the same Ethereum RPC instead.
  const { prices } = useUsdPrices(source === "binance");
  const [symbol, setSymbol] = useState("USDC");
  const now = Date.now();
  const fresh = (quote?: { usd: number; updatedAt: number }) =>
    quote && now - quote.updatedAt < PRICE_MAX_AGE ? quote.usd : undefined;
  const chainUsd =
    reads.ethereum.state === "ok" ? reads.ethereum.value.usd : {};
  const usdOf = (token: string) =>
    source === "onchain"
      ? token === "WETH"
        ? chainUsd.ETH
        : chainUsd[token]
      : fresh(prices[token as keyof typeof prices]);
  const ethUsd = usdOf("WETH");
  const chosen = tokens.find((token) => token.symbol === symbol) ?? tokens[0];
  const gasLevel = useGasLevel();
  return (
    <GasStationView
      ethereum={
        reads.ethereum.state === "ok"
          ? { state: "ok", value: reads.ethereum.value.fees }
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

export interface GasStationViewProps {
  ethereum: Reading<EthereumFees>;
  base: Reading<BaseFees>;
  /** Undefined until the first `/relay/info` read finishes. */
  relayer?: RelayerMarkup;
  relayerConfigured: boolean;
  ethUsd?: number;
  priceSource: PriceSource;
  token: FeeToken;
  usdc: FeeToken;
  tokens: string[];
  onToken: (symbol: string) => void;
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
                  ? `${formatUsd(ethUsd)} · ${priceLabel}`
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

function FeeCard({
  icon,
  title,
  reading,
  rows,
}: {
  icon: React.ReactNode;
  title: string;
  reading: Reading<{ block: number }>;
  rows?: [string, string][];
}) {
  const tone =
    reading.state === "ok"
      ? "good"
      : reading.state === "loading"
        ? "unknown"
        : "bad";
  return (
    <article className={`panel status-card is-${tone}`}>
      <header>
        <span className="status-card-icon" aria-hidden="true">
          {icon}
        </span>
        <h3>{title}</h3>
        <span className="status-state">
          <span className="status-dot" />
          {reading.state === "ok"
            ? t("As of block {block}", {
                block: reading.value.block.toLocaleString("en-US"),
              })
            : reading.state === "loading"
              ? t("Checking")
              : t("Unavailable")}
        </span>
      </header>
      {reading.state === "unavailable" ? (
        <p className="gas-card-copy">
          {t("{reason}. No estimate is shown.", {
            reason: say(reading.reason),
          })}
        </p>
      ) : (
        <dl>
          {(rows ?? [[t("Fees"), "—"]]).map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      )}
    </article>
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

function GasTableRow({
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
  ethereum?: EthereumFees;
  base?: BaseFees;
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
        <Cost cost={priced.base} />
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
              {t("Base {fee}", { fee: feeText(relay.base, token) })}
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

/** Render the same fee calculations and token choices for live and example quotes. */
export function GasPriceTable(
  props: Pick<GasStationViewProps, "token" | "usdc" | "tokens" | "onToken"> & {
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
                {fees.base
                  ? t("Base as of block {block}", {
                      block: fees.base.block.toLocaleString("en-US"),
                    })
                  : t("Base unavailable")}{" "}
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
              ethereum={fees.ethereum}
              base={fees.base}
            />
          ))}
        </tbody>
      </table>
    </section>
  );
}
