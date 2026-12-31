import React from "react";
import { createRoot } from "react-dom/client";
import { ActionReview } from "../../src/components/FundsReview";
import { DepositSteps } from "../../src/components/DepositSteps";
import { TransactionSuccess } from "../../src/components/TransactionSuccess";
import type { DepositStage, DepositTracker } from "../../src/deposit-stages";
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
 * The deposit panel as the account app docks it. `?view=progress` (the
 * default) shows a deposit's stages (`kind=sponsored|wallet`, `stage=…`),
 * `?view=failed` one that stopped at `stage`, and `?view=success` the receipt
 * with its countdown bar (`timer=` its length in ms).
 * Synthetic data for browser tests; never imported by the application.
 */
applyAppearance(readAppearance());
const query = new URLSearchParams(location.search);
const view = query.get("view") ?? "progress";
const kind = (query.get("kind") ?? "sponsored") as DepositTracker["kind"];
const tracker: DepositTracker = {
  kind,
  stage: (query.get("stage") ??
    (kind === "sponsored" ? "pickup" : "deposit")) as DepositStage,
  approval: kind === "wallet" || undefined,
  failed: view === "failed" || undefined,
};
/** What the app says while each stage runs. */
const detail: Record<DepositStage, string> = {
  sign: "Sign the deposit in your wallet. Signing uses no gas.",
  submit: "Handing the signed deposit to the intent service.",
  pickup:
    "The intent service has your signed deposit. Waiting for it to be picked up.",
  send: "The intent service picked up your deposit and is about to send it.",
  confirm: "The intent service sent your deposit. Waiting for it to confirm.",
  balance: "Your deposit confirmed. Updating your private balance.",
  approve: "Approve the token in your wallet.",
  deposit: "Confirm the transaction in your wallet.",
};

function Panel({
  title,
  className,
  children,
}: {
  title: string;
  className: string;
  children: React.ReactNode;
}) {
  return (
    <div className="fixture-dock">
      <div className="dock-panel">
        <section
          className={`modal modal-compact modal-stable account-dialog transaction-modal position-action-modal ${className}`}
          role="dialog"
          aria-label={title}
        >
          <header className="modal-header">
            <h2>{title}</h2>
          </header>
          <div className="modal-content">{children}</div>
        </section>
      </div>
    </div>
  );
}

function Fixture() {
  const [quote, setQuote] = React.useState({ maximum: "1.036182 USDC" });
  if (view === "high-fee")
    return (
      <Panel title="Review shielding" className="funds-modal">
        <ActionReview
          busy={false}
          review={{
            title: "Review shielding",
            symbol: "USDC",
            amount: "10 USDC",
            details: [],
            terms: [{ label: "Intent service fee", value: quote.maximum }],
            note: "",
            summaryTitle: "Deposit terms",
            network: "Ethereum",
            highDepositFee: quote,
            confirmLabel: "Sign and shield",
          }}
          confirm={() => setQuote({ ...quote })}
        />
      </Panel>
    );
  if (view === "success")
    return (
      <Panel title="Shielding complete" className="transaction-complete">
        <TransactionSuccess
          amountLabel="Received"
          amount="99.75 USDC"
          description="Your private balance has been updated."
          explorer={`https://sepolia.etherscan.io/tx/0x${"ab".repeat(32)}`}
          autoCloseMs={Number(query.get("timer") ?? 600_000)}
          close={() => {}}
        />
      </Panel>
    );
  if (view === "failed")
    return (
      <Panel title="Request status" className="funds-modal">
        <div className="position-dialog-content">
          <DepositSteps tracker={tracker} />
          <p className="position-request-copy" role="alert">
            The intent service did not execute this deposit. Your tokens stay in
            your wallet; review again.
          </p>
          <button className="button secondary">Back to details</button>
        </div>
      </Panel>
    );
  return (
    <Panel title="Shielding funds" className="funds-modal">
      <ActionReview
        busy
        review={{
          title: "Review deposit",
          symbol: "USDC" as TokenSymbol,
          amount: "100 USDC",
          details: [
            { label: "From", value: "Browser wallet" },
            { label: "To", value: "Private account · Aave" },
          ],
          terms: [
            { label: "You receive", value: "99.75 USDC", emphasis: true },
            { label: "Intent service fee", value: "0.25 USDC" },
            { label: "Network gas", value: "Paid by the intent service" },
          ],
          note: "Your deposit is supplied to Aave to earn variable yield.",
          summaryTitle: "Deposit terms",
          network: "Sepolia",
          confirmLabel: "Sign and shield",
        }}
        progress={
          <div>
            <DepositSteps
              tracker={tracker}
              detail={tracker.failed ? undefined : detail[tracker.stage]}
            />
          </div>
        }
      />
    </Panel>
  );
}
createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Fixture />
  </React.StrictMode>,
);
