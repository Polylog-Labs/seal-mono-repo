import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { IntentTerms } from "@seal-pool/sdk";
import mock from "../../test-support/fork-deployment.ts";
import { PositionSwapTicket } from "../../src/components/PositionSwapTicket";
import { ActionReview } from "../../src/components/FundsReview";
import { Modal } from "../../src/components/Modal";
import { MarketSwapStatus } from "../../src/components/MarketSwapStatus";
import {
  marketSwapTitle,
  orderReviewNote,
  setMarketSwap,
  startMarketSwap,
  useMarketSwap,
  type MarketSwapStatus as Status,
} from "../../src/market-swap";
import { useMarketSwapFeed } from "../../src/use-market-swap";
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
 * A market swap after Submit, on the Swap page: 100 USDC into DAI, followed through the app's own
 * feed (`useMarketSwapFeed`) from a stand-in chain the test drives through `window.__chain`:
 * - `list()`: the relayer's order book lists the intent;
 * - `fill()`: the adapter records the fill (what `wallet.intents()` reads) and the pool logs the
 *   fill's deposit (what the account's sync reads, through the app's log tap);
 * - `expire()`: a sync past the expiry reads it expired, and its note is free again.
 * `?t0=<ms>` is when the intent was published; its auction opens 5 s later, reaches the minimum at
 * 65 s and it expires at 305 s. `?view=review` shows the review before Submit instead, and
 * `&order=limit` a limit order's. `?view=proving&phase=none|loading|proving` shows the swap after
 * Submit, before it is published: preparing, readying the prover or proving (`&single=1` on one
 * thread, the page not cross-origin isolated). Synthetic data for browser tests; never imported
 * by the app.
 */
applyAppearance(readAppearance());
const config = mock as unknown as Config;
const positions = config.walletDeployment!.positions;
const sell = positions.find((p) => p.symbol === "USDC" && p.mode === "idle")!;
const buy = positions.find((p) => p.symbol === "DAI" && p.mode === "idle")!;
const params = new URLSearchParams(location.search);
const reviewOnly = params.get("view") === "review";
const proving = params.get("view") === "proving";
const proofPhase = params.get("phase") ?? "none";
const single = params.get("single") === "1";
const limit = params.get("order") === "limit";
const t0 = Number(params.get("t0") ?? Date.now());
const sold = 100_000000n;
const minimum = 99_191610596423536572n;
// The market's quote, and a fill's gas (0.003 DAI): the auction opens at the quote less the gas.
const solverGas = 3_000000000000000n;
const quote = 99_690060849597414636n + solverGas;
// After every fee, as the app computes it (`trade-receive.ts`).
const receive = limit
  ? limitReceive({ amount: minimum, relayFee: sell })
  : marketReceive({
      quote,
      minimum,
      feeBps: 0,
      solverGas,
      buy: { symbol: buy.symbol, decimals: buy.decimals },
      relayFee: sell,
    });
const start = receive.start;
const received = 99_640000000000000000n;
const BALANCE = params.has("all") ? sold : 5_000_000000n;
const ID = `0x${"5a".repeat(32)}`;
const FILL_TX = `0x${"ab".repeat(32)}`;
const seconds = BigInt(Math.floor(t0 / 1000));
const terms: IntentTerms = {
  nonce: `0x${"01".repeat(32)}`,
  sellPosition: sell.id,
  sellShares: sold,
  buyPosition: buy.id,
  startAmount: start,
  endAmount: minimum,
  auctionStart: seconds + 5n,
  auctionEnd: seconds + 65n,
  expiresAt: seconds + 305n,
  receivePrecommitment: "0x" + "01".repeat(32),
};
const preparation = orderPreparation({
  market: !limit,
  symbol: sell.symbol,
  decimals: sell.decimals,
  amount: sold,
});
const shownSold = reviewAmount(sold, sell.decimals, sell.symbol, "nearest");
const floor = reviewAmount(minimum, buy.decimals, buy.symbol, "down");
const review = {
  title: limit ? "Review limit order" : "Review swap",
  symbol: sell.symbol as TokenSymbol,
  amount: shownSold.text,
  amountTitle: shownSold.title,
  receive: {
    symbol: buy.symbol as TokenSymbol,
    amount: floor.text,
    title: floor.title,
    label: limit ? "You receive" : "Receive at least",
  },
  caption: limit ? (
    <>
      At <strong>1 USDC = 0.991916 DAI</strong> or better
    </>
  ) : undefined,
  noteTip: limit ? orderReviewNote(false) : undefined,
  details: [
    { label: "Sell from", value: "USDC · Idle" },
    { label: "Receive into", value: "DAI · Idle" },
  ],
  // As the app builds it.
  note: limit ? undefined : orderReviewNote(true),
  terms: orderTerms({
    symbol: buy.symbol,
    decimals: buy.decimals,
    receive,
    auctionSeconds: 60,
    expiresAt: Number(terms.expiresAt) * 1000,
    now: t0,
    added: preparation.terms,
    network: preparation.network,
  }),
  summaryTitle: "Order terms",
  network: "Sepolia",
};

// A wallet sync first observes the spend and then credits the account.
const chain = { status: "open" as Status, credited: false };
const wallet = {
  intents: async () => [
    {
      id: ID,
      status: chain.status,
      fill: chain.credited
        ? { transactionHash: FILL_TX, credit: received }
        : undefined,
    },
  ],
};

if (!reviewOnly && !proving)
  setMarketSwap({
    ...startMarketSwap({
      id: ID,
      chainId: config.chainId,
      terms,
      sell: { position: sell.id, symbol: sell.symbol, amount: "100" },
      buy: { position: buy.id, symbol: buy.symbol, decimals: buy.decimals },
      provingAt: t0 - 4_700,
      provedAt: t0 - 600,
      publishedAt: t0,
    }),
    review,
  });

declare global {
  interface Window {
    __chain: { list(): void; fill(): void; expire(): void };
  }
}

/** The swap from Submit until it is published: its proof, as the app reports it. */
function Proving() {
  const [observedAt] = useState(() => performance.now());
  const proofs =
    proofPhase === "none"
      ? []
      : [
          {
            id: "proof",
            status: "generating" as const,
            phase: proofPhase as "loading" | "proving",
            elapsedMs: 0,
            provingElapsedMs: proofPhase === "proving" ? 0 : undefined,
            estimatedComputeMs: single ? 12_000 : 1_500,
            threads: single ? 1 : 8,
            singleThreadReason: single
              ? { code: "not-isolated" as const }
              : undefined,
            observedAt,
          },
        ];
  return (
    <div className="app-shell">
      <main style={{ padding: 16, maxWidth: 1100, margin: "0 auto" }}>
        <Modal
          title="Swap in progress"
          compact
          close={() => {}}
          className="account-dialog transaction-modal position-action-modal funds-modal swap-status-panel"
        >
          <MarketSwapStatus
            preparation={{
              review,
              proofs,
              publishing: false,
              controls: null,
            }}
            close={() => {}}
            tryAgain={() => {}}
          />
        </Modal>
      </main>
    </div>
  );
}

function Fixture() {
  const [amount, setAmount] = useState("100");
  const [rows, setRows] = useState<{ id: string; status: string }[]>(() =>
    reviewOnly ? [] : [{ id: ID, status: "open" }],
  );
  const [book, setBook] = useState<{
    status: "loading" | "ready";
    listed?: ReadonlySet<string>;
  }>({ status: "loading" });
  const [panel, setPanel] = useState(true);
  const swap = useMarketSwap();
  /** The account's sync keeps the pool logs it read, then updates its intents. */
  const sync = async () => {
    chain.credited = chain.status === "filled";
    setRows(await wallet.intents());
  };
  useMarketSwapFeed({
    wallet,
    rows,
    setRows,
    book,
    idle: () => true,
    sync,
  });
  useEffect(() => {
    window.__chain = {
      list: () => setBook({ status: "ready", listed: new Set([ID]) }),
      fill: () => {
        chain.status = "filled";
      },
      expire: () => {
        chain.status = "expired";
        void sync();
      },
    };
  }, []);
  // An open order holds its note: the ticket offers the rest.
  const held = rows.some((row) => row.status === "open") ? sold : 0n;
  return (
    // The app shell's main, so the page lays the ticket and its dock out as the app does.
    <div className="app-shell">
      <main style={{ padding: 16, maxWidth: 1100, margin: "0 auto" }}>
        <PositionSwapTicket
          config={config}
          sell={sell}
          buy={buy}
          select={() => {}}
          amount={amount}
          setAmount={setAmount}
          mode={limit ? "limit" : "market"}
          setMode={() => {}}
          balance={BALANCE - held}
          balances={{ [sell.id]: BALANCE - held, [buy.id]: 0n }}
          heldByOrders={{ [sell.id]: held }}
          holdingOrders={{
            [sell.id]: held
              ? [
                  {
                    id: ID,
                    assets: held,
                    expiresAt: Number(terms.expiresAt) * 1000,
                  },
                ]
              : [],
          }}
          cancelOrder={() => {}}
          followedSwap={panel ? swap : undefined}
          busy={false}
          opened
          open={() => {}}
          marketAvailable
          relayAvailable
          review={() => {}}
          expiry={{ amount: "1", unit: "hours" } as never}
          setExpiry={() => {}}
        />
        {panel && (
          <Modal
            title={reviewOnly || !swap ? review.title : marketSwapTitle(swap)}
            compact
            close={() => setPanel(false)}
            // As PositionApp: past the review, the Swap page's status panel.
            smoothHeight={!(reviewOnly || !swap)}
            className={`account-dialog transaction-modal position-action-modal funds-modal${reviewOnly || !swap ? "" : " swap-status-panel"}`}
          >
            {reviewOnly || !swap ? (
              <ActionReview review={review} busy={false} />
            ) : (
              <MarketSwapStatus
                swap={swap}
                close={() => setPanel(false)}
                tryAgain={() => {
                  // As the app does: the same trade back on the ticket.
                  setPanel(false);
                  setAmount(swap.sell.amount);
                }}
              />
            )}
          </Modal>
        )}
      </main>
    </div>
  );
}
createRoot(document.getElementById("root")!).render(
  <React.StrictMode>{proving ? <Proving /> : <Fixture />}</React.StrictMode>,
);
