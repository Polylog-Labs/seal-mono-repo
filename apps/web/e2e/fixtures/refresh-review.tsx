import React from "react";
import { createRoot } from "react-dom/client";
import { ActionReview } from "../../src/components/FundsReview";
import { Modal } from "../../src/components/Modal";
import { reviewAmount } from "../../src/order-terms";
import { refreshCopy, type RefreshFor } from "../../src/refresh-review";
import { positionSharesText } from "../../src/token-amount";
import { applyAppearance, readAppearance } from "../../src/use-theme";
import type { TokenSymbol } from "../../src/types";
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

/**
 * The panel before an action whose note a maker saw, built as the app builds it
 * (`reviewRefresh`): withdrawing 1,000 USDC from an idle note of 1,993.941604 USDC, with a relay
 * fee of 0.367895 USDC (an idle share is one unit of its token). `?for=trade|payment|conversion`
 * names another action.
 * Synthetic data for browser tests; never imported by the application.
 */
applyAppearance(readAppearance());
const what = (new URLSearchParams(location.search).get("for") ??
  "withdrawal") as RefreshFor;
const idleUsdc = { symbol: "USDC", decimals: 6, mode: "idle" };
const action = reviewAmount(1_000_000000n, 6, "USDC", "nearest");
const copy = refreshCopy({
  what,
  action: action.text,
  note: positionSharesText(idleUsdc, 1_993_941604n, undefined, "nearest"),
  fee: positionSharesText(idleUsdc, 367895n, undefined, "up"),
  notes: 1,
  seenBy: "maker",
});

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <div className="app-shell">
      <main style={{ padding: 16, maxWidth: 1100, margin: "0 auto" }}>
        <Modal
          title={copy.title}
          compact
          close={() => {}}
          className="account-dialog transaction-modal position-action-modal funds-modal"
        >
          <ActionReview
            review={{
              title: copy.title,
              symbol: "USDC" as TokenSymbol,
              amount: action.text,
              amountTitle: action.title,
              caption: copy.lead,
              details: [{ label: "Position", value: "USDC · Idle" }],
              note: copy.note,
              terms: copy.terms,
              summaryTitle: "Refresh",
              network: "Sepolia",
              confirmLabel: copy.confirm,
            }}
            busy={false}
            confirm={() => {}}
          />
        </Modal>
      </main>
    </div>
  </React.StrictMode>,
);
