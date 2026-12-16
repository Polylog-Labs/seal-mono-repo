import { useState } from "react";
import { Fuel, Layers, Server } from "lucide-react";
import { t } from "../../../shared/i18n/core";
import { ASSETS, type TokenSymbol } from "../assets";
import { GasPriceTable } from "../components/gas-station/GasPriceTable";
import { useGasStationMarket } from "../components/gas-station/use-gas-station-market";
import { StatusCard } from "../components/status/StatusPage";
import {
  baseShapes,
  calldataKey,
  DEFAULT_RELAYER_MARKUP_BPS,
  formatEth,
  formatGwei,
  formatMarkup,
  formatUsd,
  gasRows,
  operatorFee,
  PUBLIC_RPC,
  priceRows,
  savedGasStationRpc,
} from "../gas-station/gas-station";
import { DEMO_USD_PRICES } from "./markets";
import "../components/gas-station/gas-station.css";

// Offline examples only. Form the total from the same numbers shown on the card.
const baseFee = 130_000_000n;
const priorityFee = 10_000_000n;
const exampleEthereum = {
  block: 0,
  baseFee,
  priorityFee,
  price: baseFee + priorityFee,
};
const exampleBase = {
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
const send = gasRows().find((row) => row.id === "send")!.gas;
const badge = (block: number) =>
  block
    ? t("Block {block}", { block: block.toLocaleString("en-US") })
    : t("Demo");

export function SandboxGas({ symbols }: { symbols: TokenSymbol[] }) {
  const [chosen, setChosen] = useState("USDC");
  // Use the same public fee history, Base oracle and price preference as Gas.
  // No account, transaction, proof or relayer request enters the demo.
  const { reads, usdOf } = useGasStationMarket(
    {
      ethereum: savedGasStationRpc("ethereum") ?? PUBLIC_RPC.ethereum,
      base: savedGasStationRpc("base") ?? PUBLIC_RPC.base,
    },
    symbols,
  );
  const ethereum =
    reads.ethereum.state === "ok" ? reads.ethereum.value.fees : exampleEthereum;
  const base = reads.base.state === "ok" ? reads.base.value : exampleBase;
  const l1 = base.l1Fees[calldataKey(send.calldata)];
  const operator = operatorFee(send.gas, base);
  const referenceEth = usdOf("WETH");
  const ethUsd = referenceEth ?? Number(DEMO_USD_PRICES.ETH);
  const feeToken = (symbol: TokenSymbol) => ({
    symbol,
    decimals: ASSETS[symbol].decimals,
    usd:
      symbol === "ETH" || symbol === "WETH"
        ? ethUsd
        : (usdOf(symbol) ?? Number(DEMO_USD_PRICES[symbol])),
  });
  const token = feeToken(symbols.find((symbol) => symbol === chosen) ?? "USDC");
  const usdc = feeToken("USDC");
  const pricing = {
    ethereum,
    base,
    ethUsd,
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
          tone={ethereum.block ? "good" : "unknown"}
          state={badge(ethereum.block)}
          rows={[
            [t("Base fee · next block"), formatGwei(ethereum.baseFee)],
            [t("Priority fee"), formatGwei(ethereum.priorityFee)],
            [t("Total"), formatGwei(ethereum.price)],
            [
              t("ETH price"),
              referenceEth === undefined
                ? `${formatUsd(ethUsd)} · ${t("Demo")}`
                : formatUsd(ethUsd),
            ],
          ]}
        />
        <StatusCard
          icon={<Layers size={18} />}
          title={t("Base")}
          tone={base.block ? "good" : "unknown"}
          state={badge(base.block)}
          rows={[
            [t("L2 gas price"), formatGwei(base.gasPrice)],
            l1 !== undefined && [t("L1 data fee · one send"), formatEth(l1)],
            operator > 0n && [
              t("Operator fee · one send"),
              formatEth(operator),
            ],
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
            [t("Price ({asset})", { asset: "USD" }), formatUsd(token.usd)],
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
