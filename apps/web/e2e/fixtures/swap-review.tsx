import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import mock from "../../test-support/fork-deployment.ts";
import { PositionSwapTicket } from "../../src/components/PositionSwapTicket";
import { tradeValue } from "../../src/components/TradeUsd";
import { units as tokenUnits } from "../../src/math";
import { ActionReview } from "../../src/components/FundsReview";
import { Modal } from "../../src/components/Modal";
import { ProofStatus } from "../../src/components/ProofStatus";
import { orderPreparation } from "../../src/order-preparation";
import { orderTerms, reviewAmount } from "../../src/order-terms";
import { limitReceive, marketReceive } from "../../src/trade-receive";
import { applyAppearance, readAppearance } from "../../src/use-theme";
import type { Config, TokenSymbol } from "../../src/types";
// The application's stylesheets, in main.tsx's order.
import "../../src/styles.css";
import "../../src/preview/preview.css";
import "../../src/wallet-home.css";
import "../../src/ui-polish.css";
import "../../src/transaction-layout.css";
import "../../src/mobile-improvements.css";
import "../../src/info-tooltip.css";
import "../../src/swap-dialog.css";
import "../../src/compact-modals.css";
import "../../src/account-polish.css";
import "../../src/shell.css";
// PositionApp's own, which the Swap page loads with it.
import "../../src/position-app.css";

/**
 * A swap's review on the Swap page, built as the app builds it (`orderTerms`, `reviewAmount`):
 * 100 USDT into DAI, an 18-decimal token, whose quote and minimum carry every decimal. The dock
 * beside the ticket on a wide screen, the whole page on a phone. `?order=limit` shows a limit
 * order's review; `?placing=1` the same review while it is placed; `?big=1` a seven-figure trade;
 * `?fee=1` a swap whose note is split first, which pays the relayer 0.278 USDT for the split.
 * Synthetic data for browser tests; never imported by the application.
 */
applyAppearance(readAppearance());
const config = mock as unknown as Config;
const positions = config.walletDeployment!.positions;
const sell = positions.find((p) => p.symbol === "USDT" && p.mode === "idle")!;
const buy = positions.find((p) => p.symbol === "DAI" && p.mode === "idle")!;
const params = new URLSearchParams(location.search);
const limit = params.get("order") === "limit";
const placing = params.get("placing") === "1";
const big = params.get("big") === "1";
const splitFee = params.get("fee") === "1";
// What the app had: the minimum after slippage, the market's quote and a fill's gas (0.003 DAI),
// so the auction opens at the quote less the gas (no protocol fee).
const sold = big ? 1_234_567_891234n : 100_000000n;
const minimum = big ? 1_231_098_765432109876543210n : 99_191610596423536572n;
const solverGas = 3_000000000000000n;
const quote =
  (big ? 1_234_000_123456789012345678n : 99_690060849597414636n) + solverGas;
const now = Date.now();
const preparation = orderPreparation({
  market: !limit,
  symbol: sell.symbol,
  decimals: sell.decimals,
  amount: sold,
});
// After every fee, as the app computes it (`trade-receive.ts`).
const units = { symbol: buy.symbol, decimals: buy.decimals };
const receive = limit
  ? limitReceive({ amount: minimum, relayFee: sell })
  : marketReceive({
      quote,
      minimum,
      feeBps: 0,
      solverGas,
      buy: units,
      relayFee: splitFee ? { ...sell, amount: 278_000n } : sell,
    });
const shownSold = reviewAmount(sold, sell.decimals, sell.symbol, "nearest");
const floor = reviewAmount(minimum, buy.decimals, buy.symbol, "down");
const title = limit ? "Review limit order" : "Review swap";
const prices = {
  USDT: { usd: 1, updatedAt: now },
  DAI: { usd: 1, updatedAt: now },
};
const review = {
  title,
  symbol: sell.symbol as TokenSymbol,
  amount: shownSold.text,
  amountTitle: shownSold.title,
  tradeUsd: {
    sell: tradeValue(prices, sell.symbol, tokenUnits(sold, sell.decimals)),
    buy: tradeValue(prices, buy.symbol, tokenUnits(minimum, buy.decimals)),
  },
  receive: {
    symbol: buy.symbol as TokenSymbol,
    amount: floor.text,
    title: floor.title,
    label: limit ? "You receive" : "Receive at least",
  },
  caption: limit ? (
    <>
      At <strong>1 USDT = 0.991916 DAI</strong> or better
    </>
  ) : undefined,
  noteTip: limit
    ? "Your funds stay in your account until a solver fills the order. The order is published without your address or balance."
    : undefined,
  details: [
    { label: "Sell from", value: "USDT · Idle" },
    { label: "Receive into", value: "DAI · Idle" },
  ],
  note: limit
    ? undefined
    : "Your funds stay in your account until a solver fills the order. The order is published without your address or balance.",
  terms: orderTerms({
    symbol: buy.symbol,
    decimals: buy.decimals,
    receive,
    auctionSeconds: 60,
    expiresAt: now + (limit ? 3600 : 300) * 1000,
    added: preparation.terms,
    network: preparation.network,
  }),
  summaryTitle: "Order terms",
  network: "Sepolia",
};

function Fixture() {
  const [amount, setAmount] = useState(big ? "1234567.891234" : "100");
  return (
    // The app shell's main, so the page lays the ticket and its dock out as the app does.
    <div className="app-shell">
      <main style={{ padding: 16, maxWidth: 1100, margin: "0 auto" }}>
        <PositionSwapTicket
          config={config}
          prices={prices}
          sell={sell}
          buy={buy}
          select={() => {}}
          amount={amount}
          setAmount={setAmount}
          mode={limit ? "limit" : "market"}
          setMode={() => {}}
          balance={5_000_000_000000n}
          balances={{ [sell.id]: 5_000_000_000000n }}
          busy={placing}
          opened
          open={() => {}}
          marketAvailable
          relayAvailable
          review={() => {}}
          expiry={{ amount: "1", unit: "hours" } as never}
          setExpiry={() => {}}
        />
        <Modal
          title={
            placing ? (limit ? "Placing limit order" : "Placing swap") : title
          }
          compact
          close={() => {}}
          className="account-dialog transaction-modal position-action-modal funds-modal"
        >
          <ActionReview
            review={review}
            busy={placing}
            progress={
              placing ? (
                <ProofStatus
                  proofs={[
                    {
                      id: "order",
                      status: "generating",
                      phase: "proving",
                      elapsedMs: 4_000,
                      estimatedComputeMs: 10_000,
                      observedAt: performance.now(),
                    },
                  ]}
                />
              ) : undefined
            }
          />
        </Modal>
      </main>
    </div>
  );
}
createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Fixture />
  </React.StrictMode>,
);
