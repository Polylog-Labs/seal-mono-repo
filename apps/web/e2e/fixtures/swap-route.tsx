import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import mock from "../../test-support/fork-deployment.ts";
import {
  PositionSwapTicket,
  type TicketMode,
} from "../../src/components/PositionSwapTicket";
import { ActionReview } from "../../src/components/FundsReview";
import { Modal } from "../../src/components/Modal";
import {
  MakerFailedNotice,
  RfqMakersPanel,
  darkPoolReview,
  type DarkPoolView,
} from "../../src/components/RfqRoute";
import { makerFailureText } from "../../src/rfq-client";
import {
  offerLive,
  pickedOffer,
  RFQ_ACCEPT_ALLOWANCE_SECONDS,
  type DarkPoolMiss,
  type DarkPoolResult,
  type MakerChoice,
  type MakerOffer,
  type RfqReference,
} from "../../src/rfq-route";
import { rfqReceive } from "../../src/trade-receive";
import { applyAppearance, readAppearance } from "../../src/use-theme";
import type { Config, TokenSymbol } from "../../src/types";
import type { RfqListing } from "@seal-pool/sdk";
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
import { testXWingKey } from "../../test-support/xwing-key";

/**
 * The Swap page's three tabs as the app shows them, with the Private quotes
 * tab's makers and quotes and the dock beside the ticket. `?mode=` opens a tab
 * (market, limit, rfq; rfq by default), `?state=` picks the tab's state
 * (quoted, outside, idle, asking, large, timeout, empty, account, failed),
 * `?amount=` the ticket's amount, and `?panel=makers` opens the maker list. In
 * the idle state nothing is asked until "Get best quote"; the makers are then
 * asked, and with `?answer=` (quoted, outside, expiring) they answer a moment
 * later. A renewal, asked when the reviewed quote runs out, answers with fresh
 * quotes, or with `?again=expiring` quotes that run out again. Every ask is
 * recorded in `window.rfqAsks` ("fresh" or "renew").
 * Synthetic data for browser tests; never imported by the application.
 */
applyAppearance(readAppearance());
const config = mock as unknown as Config;
const positions = config.walletDeployment!.positions;
// Idle positions: a share is one unit of the token.
const sell = positions.find((p) => p.symbol === "USDC" && p.mode === "idle")!;
const buy = positions.find((p) => p.symbol === "WETH" && p.mode === "idle")!;
const params = new URLSearchParams(location.search);
const now = Math.floor(Date.now() / 1000);
// The Sepolia test maker's address, and a second, smaller maker.
const MAKER = "0xc6f4d586cc41bbd3726bf0543ddfbcb76d9a0c51";
const BOB = "0x0b0B1234567890abcdef1234567890ABCDEF0b0B";
const listing = (
  maker: string,
  pairs: [string, string][],
  minShares: bigint,
  maxShares: bigint,
): RfqListing => ({
  version: 2,
  maker,
  encryptionKey: testXWingKey("ab", "rfq").slice(2),
  pairs: pairs.map(([sellPosition, buyPosition]) => ({
    sellPosition,
    buyPosition,
  })),
  minShares,
  maxShares,
  expiresAt: now + 3600,
  signature: "0x",
});
const state = params.get("state") ?? "quoted";
const answer = params.get("answer");
const makers =
  state === "empty"
    ? []
    : [
        listing(
          MAKER,
          [
            [sell.id, buy.id],
            [buy.id, sell.id],
          ],
          10n ** 6n,
          25n * 10n ** 17n,
        ),
        listing(BOB, [[sell.id, buy.id]], 10n ** 6n, 150n * 10n ** 6n),
      ];
// 100 USDC at 4,000 USDC/WETH, and a maker paying a little less. Quotes
// settle within three minutes: valid for 2:00, usable for 1:45.
const offer = (maker: string, buyAssets: bigint, usable = 105): MakerOffer => ({
  maker,
  buyPosition: buy.id,
  buyShares: buyAssets,
  buyAssets,
  feeShares: 420_000n,
  validUntil:
    Math.floor(Date.now() / 1000) + usable + RFQ_ACCEPT_ALLOWANCE_SECONDS,
});
/** Thousandths of a WETH, in wei: `WETH(25)` is 0.025 WETH. */
const WETH = (thousandths: number) =>
  BigInt(Math.round(thousandths * 1000)) * 10n ** 12n;
// The market quote on Swap for 100 USDC: both quotes are within 0.5% of 0.0249 WETH; neither is
// within 0.5% of 0.0255 WETH.
const market = (thousandths: number): RfqReference => ({
  source: "market",
  amount: WETH(thousandths),
});
const misses: Record<string, DarkPoolMiss> = {
  large: "large",
  timeout: "unanswered",
  // After a refusal the quote is not offered again.
  failed: "failed",
};
/** A round of quotes: `expiring` ones are usable for four seconds, `renewed` pay a little more. */
const round = (kind: string, reference?: RfqReference): DarkPoolResult =>
  ({
    phase: "quoted",
    reference: reference ?? market(kind === "outside" ? 25.5 : 24.9),
    offers:
      kind === "renewed"
        ? [offer(MAKER, WETH(25.1)), offer(BOB, WETH(24.8))]
        : [
            offer(MAKER, WETH(25), kind === "expiring" ? 4 : 105),
            offer(BOB, WETH(24.8), kind === "expiring" ? 4 : 105),
          ],
  }) as unknown as DarkPoolResult;
const initial: DarkPoolResult | undefined =
  state === "quoted" || state === "outside"
    ? round(state)
    : misses[state]
      ? { phase: "none", why: misses[state] }
      : undefined;
const asks: string[] = [];
(window as unknown as { rfqAsks: string[] }).rfqAsks = asks;
// The maker took our leg and sent nothing back in time.
const FAILED = makerFailureText(
  new Error("The maker timed out"),
  true,
  now + 120,
);

function Fixture() {
  const [mode, setMode] = useState<TicketMode>(
    (params.get("mode") as TicketMode) ?? "rfq",
  );
  const [amount, setAmount] = useState(
    params.get("amount") ?? (state === "large" ? "2000" : "100"),
  );
  const [result, setResult] = useState(initial);
  // "Get best quote" pressed: the makers are being asked.
  const [asked, setAsked] = useState(false);
  const [choice, setChoice] = useState<MakerChoice>({ kind: "all" });
  const [panel, setPanel] = useState(
    params.get("panel") ?? (state === "failed" ? "failed" : ""),
  );
  const [picked, setPicked] = useState<string>();
  // As the app's hook does when a quote runs out: render again, so the ticket follows.
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setTick((n) => n + 1), 500);
    return () => clearInterval(timer);
  }, []);
  const selected =
    result?.phase === "quoted" ? pickedOffer(result.offers, picked) : undefined;
  const useSwap = () => {
    setPanel("");
    setMode("market");
  };
  const darkPool: DarkPoolView = {
    loaded: true,
    makers,
    account: state !== "account",
    asking: state === "asking" || asked,
    result,
    selected,
    pick: setPicked,
    // As in the app: asking closes the review, and drops the pick.
    askAgain: (renew) => {
      asks.push(renew ? "renew" : "fresh");
      setPanel((open) => (open === "review" ? "" : open));
      setPicked(undefined);
      setAsked(true);
      const kind = renew ? (params.get("again") ?? "renewed") : answer;
      if (!kind) return;
      // A renewal keeps the first round's reference.
      const reference =
        renew && result?.phase === "quoted" ? result.reference : undefined;
      setTimeout(() => {
        setResult(round(kind, reference));
        setAsked(false);
      }, 500);
    },
    openMakers: () => setPanel("makers"),
    useSwap,
    fee: () => "0.42 USDC",
  };
  const review =
    selected &&
    darkPoolReview(
      {
        title: "Review trade",
        symbol: "USDC" as TokenSymbol,
        amount: `${amount} USDC`,
        details: [{ label: "Sell from", value: "USDC · Idle" }],
        terms: [],
        note: "",
        summaryTitle: "Trade terms",
        network: "Sepolia",
      },
      {
        offer: selected,
        symbol: "WETH" as TokenSymbol,
        decimals: buy.decimals,
        // After every fee, as the app computes it: the relayer's 0.42 USDC is paid on top of the sale.
        receive: rfqReceive(selected, {
          sell: { symbol: sell.symbol, decimals: sell.decimals, fee: 420_000n },
          buy: { symbol: buy.symbol, decimals: buy.decimals },
        }),
        into: "WETH · Idle",
        chosen: "WETH · Idle",
      },
    );
  const reviewing = panel === "review" && mode === "rfq" && review;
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
          mode={mode}
          setMode={(next) => {
            setPanel("");
            setMode(next);
          }}
          balance={5000_000000n}
          balances={{ [sell.id]: 5000_000000n }}
          busy={false}
          opened={state !== "account"}
          open={() => {}}
          marketAvailable
          relayAvailable
          review={() => setPanel("review")}
          expiry={{ amount: "30", unit: "minutes" } as never}
          setExpiry={() => {}}
          reviewing={
            reviewing
              ? {
                  label: "Accept quote",
                  submit: () => {},
                  // The quote under review ran out.
                  disabled: !(selected && offerLive(selected)),
                }
              : undefined
          }
          // As in the app: an edit after review closes the review.
          onEdit={() => setPanel((open) => (open === "review" ? "" : open))}
          darkPool={darkPool}
        />
        {panel === "makers" ? (
          <RfqMakersPanel
            makers={makers}
            positions={positions}
            refusals={{ [BOB.toLowerCase()]: 1 }}
            choice={choice}
            onChoice={setChoice}
            close={() => setPanel("")}
          />
        ) : reviewing ? (
          <Modal
            title={reviewing.title}
            compact
            close={() => setPanel("")}
            className="account-dialog transaction-modal position-action-modal funds-modal"
          >
            <ActionReview review={reviewing} busy={false} />
          </Modal>
        ) : panel === "failed" ? (
          <Modal
            title="Request status"
            compact
            close={() => setPanel("")}
            className="account-dialog transaction-modal position-action-modal funds-modal"
          >
            <div className="position-dialog-content">
              <MakerFailedNotice text={FAILED} useSwap={useSwap} />
              <button className="button secondary" onClick={() => setPanel("")}>
                Back to details
              </button>
            </div>
          </Modal>
        ) : null}
      </main>
    </div>
  );
}
createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Fixture />
  </React.StrictMode>,
);
