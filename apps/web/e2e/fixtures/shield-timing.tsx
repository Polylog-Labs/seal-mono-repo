import React from "react";
import { createRoot } from "react-dom/client";
import { ShieldPage } from "../../src/components/shield/ShieldPage";
import type { PoolEvent } from "../../src/shield-guidance";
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
import "../../src/mobile-fit.css";

/**
 * The Shield page with a day of pool activity: 5 deposits, 23 private actions
 * and 4 withdrawals, and 1,098.39 USDC shielded. `?case=` picks where the
 * account's USDC came from:
 * - `received` (the default): a private payment 4.5 hours ago, no deposit;
 * - `deposit`: the account's own deposit 30 hours ago;
 * - `recent`: the account's own deposit 3 hours ago;
 * - `unknown`: neither on record, so the guidance goes by the pool's pace;
 * - `loading`: pool activity not read yet.
 * `&wallet` adds a connected wallet's balances: its WETH is worth the most, then DAI, then USDC.
 * A withdrawal that goes through is written to `data-withdrawal` on the body.
 * Synthetic data for browser tests; never imported by the application.
 */
applyAppearance(readAppearance());
const HOUR = 3_600_000;
const now = Date.now();
const params = new URLSearchParams(location.search);
const view = params.get("case") ?? "received";
let n = 0;
const event = (
  kind: PoolEvent["kind"],
  hoursAgo: number,
  extra: Partial<PoolEvent> = {},
): PoolEvent => {
  const id = `0x${(++n).toString(16).padStart(64, "0")}`;
  return { id, transaction: id, kind, time: now - hoursAgo * HOUR, ...extra };
};
const deposit = (symbol: TokenSymbol, amount: number, hoursAgo: number) =>
  event("deposit", hoursAgo, { symbol, amount });
const withdrawal = (symbol: TokenSymbol, amount: number, hoursAgo: number) =>
  event("withdraw", hoursAgo, { symbol, amount });
const actions = Array.from({ length: 23 }, (_, i) => event("action", i + 0.5));
/** The private payment that brought this account's USDC: the action 4.5 hours ago. */
const payment = actions[4];
const day = [
  ...actions,
  deposit("USDC", 1000, 2),
  deposit("WETH", 1, 5),
  deposit("USDT", 500, 8),
  deposit("DAI", 250, 12),
  deposit("WETH", 0.5, 20),
  withdrawal("USDC", 250, 3),
  withdrawal("WETH", 1, 6),
  withdrawal("USDC", 1000, 10),
  withdrawal("USDT", 100, 15),
];
const own =
  view === "deposit"
    ? [event("deposit", 30, { symbol: "USDC", amount: 1100, mine: true })]
    : view === "recent"
      ? [event("deposit", 3, { symbol: "USDC", amount: 1100, mine: true })]
      : [];
const events = [...day, ...own].sort((a, b) => b.time - a.time);

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <div className="app-shell">
      <div className="main-column">
        <div className="app-body">
          <main id="main-content">
            <ShieldPage
              tokens={
                params.has("wallet")
                  ? ["USDC", "USDT", "WETH", "DAI"]
                  : ["USDC", "USDT", "WETH"]
              }
              shielded={{ USDC: 1098.39, USDT: 0, WETH: 0 }}
              events={view === "loading" ? [] : events}
              eventsStatus={view === "loading" ? "waiting" : "ready"}
              arrivals={
                view === "received" ? { USDC: payment.transaction } : undefined
              }
              now={now}
              {...(params.has("wallet") && {
                wallet: { USDC: 25, USDT: 0, WETH: 0.5, DAI: 30 },
                walletEth: true,
                prices: {
                  USDC: { usd: 1, updatedAt: now },
                  WETH: { usd: 3000, updatedAt: now },
                  DAI: { usd: 1, updatedAt: now },
                },
              })}
              destinations={[]}
              onDeposit={() => undefined}
              onWithdraw={(symbol, amount, to) => {
                document.body.dataset.withdrawal = `${amount} ${symbol} to ${to}`;
              }}
            />
          </main>
        </div>
      </div>
    </div>
  </React.StrictMode>,
);
