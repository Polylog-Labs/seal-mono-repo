import {
  setPriceSource,
  usePriceSource,
  type PriceSource,
} from "../price-preferences";
import { en, say, t } from "../../../shared/i18n/core";
import { appShell } from "../platform/shell";
import "./price-settings.css";

const SOURCES: { value: PriceSource; label: string }[] = [
  { value: "binance", label: en("Fast (Binance)") },
  { value: "onchain", label: en("On-chain only (your RPC)") },
];

export function PriceSettings() {
  const source = usePriceSource();
  return (
    <section className="panel settings-panel" aria-label={t("Prices")}>
      <div className="panel-heading">
        <h2>{t("Prices")}</h2>
      </div>
      <div className="setting-row price-source-row">
        <div>
          <strong>{t("Portfolio values")}</strong>
          <p>
            {source === "binance"
              ? appShell
                ? t(
                    "Refresh supported assets from Binance every minute. Other assets use on-chain prices from your RPC.",
                  )
                : t(
                    "Refresh supported assets from Binance every minute. Other assets use SEAL’s cached price feed.",
                  )
              : t(
                  "Read Chainlink and Aave price oracles through your RPC. No price service is contacted.",
                )}
          </p>
        </div>
        <div
          className="segmented-control"
          role="group"
          aria-label={t("Portfolio values")}
        >
          {SOURCES.map(({ value, label }) => (
            <button
              key={value}
              type="button"
              aria-pressed={source === value}
              onClick={() => setPriceSource(value)}
            >
              {say(label)}
            </button>
          ))}
        </div>
      </div>
      <p className="fine-print">
        {source === "binance"
          ? appShell
            ? t(
                "Binance sees your IP address. SEAL sends a fixed list of markets, never your wallet address or balance. Estimates use 1 USDT per dollar and the ETH price for WETH.",
              )
            : t(
                "Binance and SEAL’s feed can see your IP address. Wallet addresses, holdings and balances are never sent. Binance estimates treat 1 USDT as $1; WETH uses ETH’s market price.",
              )
          : t(
              "Your RPC sees which price feeds are read, as it sees your other reads. Each feed has its own update interval. XAUT uses the gold price, which pauses at weekends and can differ from the token’s trading price.",
            )}{" "}
        {t("Trading still uses contract quotes.")}
      </p>
    </section>
  );
}
