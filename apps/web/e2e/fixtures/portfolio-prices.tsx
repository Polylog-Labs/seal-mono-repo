import React from "react";
import { createRoot } from "react-dom/client";
import { useUsdPrices } from "../../src/prices";
import { PriceSettings } from "../../src/components/PriceSettings";
import type { Config } from "../../src/types";
import manifest from "../../../../seal-pool/packages/contracts/deployments/ethereum-assets.json";
import "../../src/styles.css";

/** Ethereum, read through an intercepted RPC: on-chain mode needs no other host. */
const config = {
  chainId: 1,
  chainName: "Ethereum",
  rpcUrl: "https://prices-rpc.example.test/",
  aavePool: "0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2",
  tokens: manifest.tokens.map((token) => ({
    symbol: token.symbol,
    address: token.address,
    decimals: token.decimals,
    stablecoin: ["USDC", "USDT", "DAI", "PYUSD"].includes(token.symbol),
  })),
} as unknown as Config;
function Quotes({ name }: { name: string }) {
  const { prices } = useUsdPrices(true, config);
  return (
    <section aria-label={name}>
      {["WETH", "WBTC", "USDT", "DAI"].map((symbol) => (
        <output key={symbol} aria-label={`${name} ${symbol}`}>
          {prices[symbol as keyof typeof prices]?.usd ?? "Unavailable"}
        </output>
      ))}
    </section>
  );
}
createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <PriceSettings />
    <Quotes name="Portfolio" />
    <Quotes name="Asset list" />
  </React.StrictMode>,
);
