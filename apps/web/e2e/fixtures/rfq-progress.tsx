import React from "react";
import { createRoot } from "react-dom/client";
import mock from "../../test-support/fork-deployment.ts";
import { ActionReview } from "../../src/components/FundsReview";
import {
  DarkPoolQuotes,
  MakerFailedNotice,
  darkPoolReview,
  type DarkPoolView,
} from "../../src/components/RfqRoute";
import { RfqSteps } from "../../src/components/RfqSteps";
import { makerFailureText } from "../../src/rfq-client";
import {
  advanceRfqProgress,
  failRfqProgress,
  setRfqProgress,
  startRfqProgress,
  useRfqProgress,
  type RfqProgress,
} from "../../src/rfq-progress";
import type { DarkPoolResult, MakerOffer } from "../../src/rfq-route";
import { rfqReceive } from "../../src/trade-receive";
import { applyAppearance, readAppearance } from "../../src/use-theme";
import type { Config, TokenSymbol } from "../../src/types";
import {
  type RfqListing,
  type RfqStage,
} from "@seal-pool/sdk";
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
import "../../src/position-app.css";
import { testXWingKey } from "../../test-support/xwing-key";

/**
 * A private-quote trade being settled, as the Swap page shows it: the quote list
 * beside the dock's "Swapping with a maker" panel. `?stage=` is the last stage
 * the taker reported (settling by default), `?view=failed` a trade the maker
 * didn't settle, and `?expired=1` a quote whose countdown already ran out.
 * Synthetic data for browser tests; never imported by the application.
 */
applyAppearance(readAppearance());
const config = mock as unknown as Config;
const positions = config.walletDeployment!.positions;
const sell = positions.find((p) => p.symbol === "USDC" && p.mode === "idle")!;
const buy = positions.find((p) => p.symbol === "USDT" && p.mode === "idle")!;
const query = new URLSearchParams(location.search);
const view = query.get("view") ?? "progress";
const stage = (query.get("stage") ?? "settling") as RfqStage;
const MAKER = "0x86bB9144D439d6227092f08004Cd58E5912ccA61";
const REQUEST = `0x${"5a".repeat(32)}`;
const now = Date.now();
const seconds = Math.floor(now / 1000);
const listing: RfqListing = {
  version: 2,
  maker: MAKER,
  encryptionKey: testXWingKey("ab", "rfq").slice(2),
  pairs: [{ sellPosition: sell.id, buyPosition: buy.id }],
  minShares: 10n ** 12n,
  maxShares: 5n * 10n ** 15n,
  expiresAt: seconds + 3600,
  signature: "0x",
};
// 100 USDC for 99.6908 USDT; the quote was taken half a minute ago.
const offer: MakerOffer = {
  maker: MAKER,
  buyPosition: buy.id,
  buyShares: 99_690_800n * 10n ** 6n,
  buyAssets: 99_690_800n,
  feeShares: 692_210n * 10n ** 6n,
  validUntil: seconds + (query.get("expired") ? -5 : 60),
};
const result = {
  phase: "quoted",
  round: { request: { id: REQUEST } },
  relayQuote: {},
  offers: [offer],
} as unknown as DarkPoolResult;
/** The stages up to `last`, as `acceptQuote` reports them over a typical trade. */
const timeline: [RfqStage, number][] = [
  ["proving", 300],
  ["proved", 13_800],
  ["accepted", 14_200],
  ["maker-leg", 28_600],
  ["settling", 29_400],
  ["confirmed", 36_100],
  ["settled", 37_000],
];
const reached = timeline.slice(
  0,
  timeline.findIndex(([name]) => name === stage) + 1,
);
const started = now - (reached.at(-1)?.[1] ?? 0) - 4_000;
let progress: RfqProgress = reached.reduce(
  (known, [name, at]) =>
    advanceRfqProgress(
      known,
      name,
      name === "confirmed" ? { transactionHash: `0x${"9e".repeat(32)}` } : {},
      started + at,
    ),
  startRfqProgress(
    { ...offer, requestId: REQUEST, chainId: config.chainId },
    started,
  ),
);
if (view === "failed") progress = failRfqProgress(progress);
setRfqProgress(progress);

const darkPool: DarkPoolView = {
  loaded: true,
  makers: [listing],
  account: true,
  asking: false,
  result: view === "failed" ? { phase: "none", why: "failed" } : result,
  selected: offer,
  pick: () => {},
  openMakers: () => {},
  fee: () => "0.69221 USDC",
};
const review = darkPoolReview(
  {
    title: "Review trade",
    symbol: "USDC" as TokenSymbol,
    amount: "100 USDC",
    details: [{ label: "Sell from", value: "USDC · Idle" }],
    terms: [],
    note: "",
    summaryTitle: "Trade terms",
    network: "Sepolia",
  },
  {
    offer,
    symbol: "USDT" as TokenSymbol,
    decimals: buy.decimals,
    // After every fee, as the app computes it: the relayer is paid 0.69221 USDC on top of the sale.
    receive: rfqReceive(offer, {
      sell: { symbol: sell.symbol, decimals: sell.decimals, fee: 692_210n },
      buy: { symbol: buy.symbol, decimals: buy.decimals },
    }),
    into: "USDT · Idle",
  },
);
const FAILED = makerFailureText(
  new Error("The maker timed out"),
  true,
  seconds + 120,
);

function Dock() {
  const current = useRfqProgress();
  return (
    <div className="dock-panel">
      <section
        className="modal modal-compact modal-stable account-dialog transaction-modal position-action-modal funds-modal"
        role="dialog"
        aria-label={
          view === "failed" ? "Request status" : "Swapping with a maker"
        }
      >
        <header className="modal-header">
          <h2>
            {view === "failed" ? "Request status" : "Swapping with a maker"}
          </h2>
        </header>
        <div className="modal-content">
          {view === "failed" ? (
            <div className="position-dialog-content">
              <MakerFailedNotice
                text={FAILED}
                progress={current}
                useSwap={() => {}}
              />
              <button className="button secondary">Back to details</button>
            </div>
          ) : (
            <ActionReview
              review={review}
              busy
              progress={<div>{current && <RfqSteps progress={current} />}</div>}
            />
          )}
        </div>
      </section>
    </div>
  );
}

function Fixture() {
  return (
    <div className="app-shell">
      <div className="fixture-page">
        <section
          className="fixture-quotes swap-ticket"
          aria-label="Private quotes"
        >
          <DarkPoolQuotes
            view={darkPool}
            positions={positions}
            sell={sell}
            buy={buy}
            buyPositions={[buy.id]}
            amount={100_000000n}
            disabled
          />
        </section>
        <div className="fixture-dock">
          <Dock />
        </div>
      </div>
    </div>
  );
}
createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Fixture />
  </React.StrictMode>,
);
