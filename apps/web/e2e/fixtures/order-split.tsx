import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import mock from "../../test-support/fork-deployment.ts";
import { PositionSwapTicket } from "../../src/components/PositionSwapTicket";
import { ActionReview } from "../../src/components/FundsReview";
import { ProofStatus } from "../../src/components/ProofStatus";
import {
  oneProofAmount,
  orderNotes,
  splitsFirst,
  worthSplitting,
} from "../../src/order-notes";
import { orderPreparation, type HoldReason } from "../../src/order-preparation";
import { orderTerms } from "../../src/order-terms";
import { limitReceive } from "../../src/trade-receive";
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

/**
 * The swap ticket and order review for an order smaller than its note, as
 * the account app shows them: a 2,400 USDC note, a 99.63 USDC one, and a 100
 * USDC limit order. The order splits the large note first (two private
 * proofs, one action): the ticket says so and offers 99.62 for one proof, and
 * the review offers holding the note whole instead. `?hold=<reason>` shows
 * the review when the split can't happen, and the order holds the whole note.
 * Synthetic data for browser tests; never imported by the application.
 */
applyAppearance(readAppearance());
const config = mock as unknown as Config;
const positions = config.walletDeployment!.positions;
const sell = positions.find((p) => p.symbol === "USDC" && p.mode === "idle")!;
const buy = positions.find((p) => p.symbol === "USDT")!;
const note = 2400_000000n,
  small = 99_630000n,
  order = 100_000000n;
// Idle USDC: 10^6 shares a token unit.
const SHARES = 1_000_000n;
const notes = [note, small].map((value, index) => ({
  cm: "0x" + (index + 1).toString(16).padStart(64, "0"),
  shares: value * SHARES,
  index,
  committed: true,
}));
const balance = note + small;
const plan = orderNotes(notes, order * SHARES)!;
const held = plan.held / SHARES;
const hold = new URLSearchParams(location.search).get(
  "hold",
) as HoldReason | null;
const orderNote = "The order waits until a solver fills it.";

function Fixture() {
  const [amount, setAmount] = useState("100");
  // The app's own review pieces, with a 0.05 USDC relay fee for the split.
  const preparation = orderPreparation({
    market: false,
    symbol: "USDC",
    decimals: 6,
    amount: order,
    funds: {
      held,
      afterHold: balance - held,
      splitHeld: order,
      afterSplit: balance - order - 50_000n,
    },
    split:
      !hold && worthSplitting(plan.held, order * SHARES)
        ? { fee: 50_000n, held }
        : undefined,
    hold: hold ? { held, reason: hold } : undefined,
  });
  // As the app lists them (`orderTerms`): the split's relay fee is the order's Relayer fee.
  const terms = (
    added: { label: string; value: string }[],
    network: { label: string; value: string },
    relayFee?: bigint,
  ) =>
    orderTerms({
      symbol: "USDT",
      decimals: 6,
      receive: limitReceive({
        amount: 100_100000n,
        relayFee: { symbol: "USDC", decimals: 6, amount: relayFee },
      }),
      auctionSeconds: 60,
      expiresAt: Date.now() + 30 * 60_000,
      added,
      network,
    });
  const noteFor = (sentence?: string) =>
    sentence ? `${sentence} ${orderNote}` : orderNote;
  // One stable choice, as the app's review keeps it.
  const [choice] = useState(
    () =>
      preparation.ways && {
        legend: "How to place it",
        options: preparation.ways.map((way) => ({
          id: way.id,
          label: way.label,
          detail: way.detail,
          review: {
            terms: terms(way.terms, way.network, way.relayFee),
            proofNote: way.proofNote,
            noteTip: !way.note,
            note: noteFor(way.note),
          },
        })),
        onChange: (id: string) => {
          document.body.dataset.way = id;
        },
      },
  );
  const now = performance.now();
  return (
    <main
      style={{
        display: "grid",
        gap: 24,
        padding: 16,
        maxWidth: 1040,
        margin: "0 auto",
      }}
    >
      <section aria-label="Ticket" style={{ maxWidth: 480 }}>
        <PositionSwapTicket
          config={config}
          sell={sell}
          buy={buy}
          select={() => {}}
          amount={amount}
          setAmount={setAmount}
          mode="limit"
          setMode={() => {}}
          balance={balance}
          balances={{ [sell.id]: balance }}
          busy={false}
          opened
          open={() => {}}
          marketAvailable
          relayAvailable
          review={() => {}}
          expiry={{ amount: "30", unit: "minutes" } as never}
          setExpiry={() => {}}
          proofAdvice={(_, assets, market, minimum) =>
            splitsFirst(notes, assets * SHARES, undefined, market)
              ? {
                  use: oneProofAmount({
                    notes,
                    market,
                    amount: assets,
                    decimals: 6,
                    ratio: { assets: balance, shares: balance * SHARES },
                    minimum,
                    balance,
                  }),
                }
              : undefined
          }
        />
      </section>
      <section
        aria-label="Order review"
        className="dock-panel"
        style={{ maxWidth: 468 }}
      >
        <div className="modal">
          <ActionReview
            busy={false}
            review={{
              title: "Review limit order",
              symbol: "USDC" as TokenSymbol,
              amount: "100 USDC",
              receive: {
                symbol: "USDT" as TokenSymbol,
                amount: "100.1 USDT",
                label: "You receive",
              },
              details: [
                { label: "Sell from", value: "USDC · Idle" },
                { label: "Receive into", value: "USDT · Aave" },
              ],
              terms: terms(
                preparation.terms,
                preparation.network,
                preparation.relayFee,
              ),
              noteTip: !preparation.note,
              caption: "At 1 USDC = 1.001 USDT or better",
              note: noteFor(preparation.note),
              proofNote: preparation.proofNote,
              choice,
              summaryTitle: "Order terms",
              network: "Sepolia",
            }}
          />
        </div>
      </section>
      {preparation.proofs === 2 && (
        <section
          aria-label="Order progress"
          className="dock-panel"
          style={{ maxWidth: 468 }}
        >
          <div className="modal">
            {/* The first proof is in; the balance is being prepared before the second. */}
            <ProofStatus
              proofs={[
                {
                  id: "split",
                  status: "complete",
                  elapsedMs: 9_400,
                  observedAt: now,
                },
              ]}
              total={2}
              detail="Waiting for the relayer to confirm your balance."
            />
            {/* The order's own proof: the same progress, past halfway. */}
            <ProofStatus
              proofs={[
                {
                  id: "split",
                  status: "complete",
                  elapsedMs: 9_400,
                  observedAt: now,
                },
                {
                  id: "order",
                  status: "generating",
                  phase: "proving",
                  elapsedMs: 4_000,
                  estimatedComputeMs: 10_000,
                  observedAt: now,
                },
              ]}
              total={2}
            />
          </div>
        </section>
      )}
    </main>
  );
}
createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Fixture />
  </React.StrictMode>,
);
