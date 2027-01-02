import { useState } from "react";
import { createRoot } from "react-dom/client";
import "../../src/styles.css";
import "../../src/preview/preview.css";
import "../../src/ui-polish.css";
import "../../src/transaction-layout.css";
import "../../src/mobile-improvements.css";
import "../../src/compact-modals.css";
import { MarketSkeleton } from "../../src/margin/MarketSkeleton";
import MarginDesk from "../../src/margin/MarginDesk";
import { quoteClose, risk } from "../../src/margin/quotes";
import { tokenUsd } from "../../src/margin/valuation";
import { marginPair } from "../../../shared/margin-markets";
import type { Position, Source } from "../../src/margin/orders";
import { testMarket } from "./margin-market";

const params = new URLSearchParams(window.location.search);
const loop = params.has("loop");
const market = testMarket(params.has("base") ? 8453 : 1);
const sources: Source[] = Object.entries(market.reserves).flatMap(
  ([symbol, r]) =>
    (["wallet", "seal"] as const).map((funding) => ({
      id: funding + symbol,
      symbol,
      funding,
      balance: 10_000n * 10n ** BigInt(r.decimals),
      mode: "idle",
    })),
);
if (params.has("aaveEth")) {
  for (const source of sources)
    if (source.funding === "seal" && source.symbol === "WETH")
      source.balance = 0n;
  for (const mode of ["aave", "idle"] as const)
    sources.push({
      id: mode,
      funding: "seal",
      symbol: "ETH",
      mode,
      balance: mode === "aave" ? 2n * 10n ** 18n : 10n ** 18n,
    });
}
if (params.has("usdcOnly")) {
  for (const source of sources)
    if (source.symbol !== "USDC") source.balance = 0n;
  sources.push({
    id: "native",
    funding: "seal",
    symbol: "ETH",
    mode: "idle",
    balance: 0n,
  });
}
function Fixture() {
  const [positions, setPositions] = useState<Position[]>([]);
  const [waiting, setWaiting] = useState(params.has("wait"));
  if (waiting)
    return (
      <>
        <MarketSkeleton loop={loop} />
        <button onClick={() => setWaiting(false)}>Resolve</button>
      </>
    );
  return (
    <MarginDesk
      loop={loop}
      market={market}
      positions={positions}
      sources={sources}
      fees={{ wallet: 2n, seal: 2n }}
      sandbox
      canSponsor
      canOpen
      canConvert={!params.has("noConversion")}
      hidden={params.has("hidden")}
      deposit={() => {}}
      reviewClose={async (position) => ({
        kind: "close",
        position,
        closingBps: 2n,
        order: await quoteClose(market, position, 2n),
      })}
      submit={async (review, confirmGas) => {
        if (review.kind === "edit") {
          const { position: p, collateral, debt, order } = review;
          const { health } = risk(
            market,
            p.side,
            collateral,
            debt,
            p.instrument,
            p.eModeCategory,
          );
          const pair = marginPair(market.network, p.side, p.instrument);
          const flow =
            "margin" in order
              ? tokenUsd(order.margin, market.reserves[review.source!.symbol])
              : -tokenUsd(order.minAssetsOut, market.reserves[pair.collateral]);
          setPositions([
            {
              ...p,
              collateral,
              debt,
              nonce: p.nonce + 1n,
              health: health ?? 2n ** 256n - 1n,
              netFundingUsd: p.netFundingUsd! + flow,
            },
          ]);
          return {};
        }
        if (review.kind === "close") {
          setPositions([]);
          return {
            proceeds:
              review.position.funding === "wallet"
                ? review.order.minAssetsOut
                : undefined,
          };
        }
        if (
          confirmGas &&
          !(await confirmGas({
            networkUsdc: 1_000000n,
            fee: 1_100000n,
            expiresAt: market.time + 60,
          }))
        )
          return;
        const q = review.quote;
        const { health } = risk(
          market,
          q.side,
          q.collateral,
          q.debt,
          q.instrument,
        );
        setPositions([
          {
            ...q,
            health: health!,
            netFundingUsd: tokenUsd(
              q.margin,
              market.reserves[review.source.symbol],
            ),
            eModeCategory: q.order.eModeCategory,
            poolFee: q.order.poolFee,
            account: "test",
            funding: review.source.funding,
            nonce: 1n,
            salt: "0x",
          },
        ]);
        return {};
      }}
    />
  );
}
createRoot(document.getElementById("root")!).render(<Fixture />);
