import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import type { PoolPosition } from "@seal-pool/sdk";
import mock from "../../test-support/fork-deployment.ts";
import {
  PositionSwapTicket,
  type TicketMode,
} from "../../src/components/PositionSwapTicket";
import { ShieldPage } from "../../src/components/shield/ShieldPage";
import {
  NOTHING_IN_FLIGHT,
  type PositionFunds,
} from "../../src/position-funds";
import { applyAppearance, readAppearance } from "../../src/use-theme";
import type { Config } from "../../src/types";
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
import "../../src/position-app.css";

/**
 * USDC held in both of its positions, as the Overview adds them up: 1,993.94 idle and 897.336728
 * in Aave. `?view=` shows the Swap ticket (`swap`, the default) or the Shield card (`shield`);
 * `?case=held` puts 100 of the idle USDC in an open order that expires in about 3 minutes;
 * `?mode=` opens a ticket tab (market, limit, rfq) and `?amount=` fills the amount. The ticket starts
 * on the Aave position, as the app might, and picks the larger by itself. Cancels and withdrawals
 * are recorded in `window.fixtureEvents`; `window.fixtureSync(idle, aave)` stands for a sync that
 * finds new balances, in token units.
 * Synthetic data for browser tests; never imported by the application.
 */
applyAppearance(readAppearance());
const config = mock as unknown as Config;
const positions = config.walletDeployment!.positions;
const usdc = (mode: string) =>
  positions.find((p) => p.symbol === "USDC" && p.mode === mode)!;
const idle = usdc("idle"),
  aave = usdc("aave");
const dai = positions.find((p) => p.symbol === "DAI" && p.mode === "idle")!;
const params = new URLSearchParams(location.search);
const view = params.get("view") ?? "swap";
const held = params.get("case") === "held" ? 100_000000n : 0n;
const now = Date.now();
const IDLE = 1993_940000n,
  AAVE = 897_336728n;
const ORDER =
  "0x00000000000000000000000000000000000000000000000000000000000000aa";
const order = { id: ORDER, assets: held, expiresAt: now + 150_000 };
const events: unknown[] = [];
(window as unknown as { fixtureEvents: unknown[] }).fixtureEvents = events;
const WALLET = "0x1111111111111111111111111111111111111111";

const funds: PositionFunds[] = [
  {
    id: idle.id,
    mode: "idle",
    total: IDLE,
    held,
    orders: held ? [order] : [],
    inFlight: NOTHING_IN_FLIGHT,
  },
  {
    id: aave.id,
    mode: "aave",
    total: AAVE,
    held: 0n,
    orders: [],
    inFlight: NOTHING_IN_FLIGHT,
  },
];

function Ticket() {
  const [sell, setSell] = useState<PoolPosition>(aave);
  const [buy, setBuy] = useState<PoolPosition>(dai);
  const [amount, setAmount] = useState(params.get("amount") ?? "");
  const [mode, setMode] = useState<TicketMode>(
    (params.get("mode") as TicketMode | null) ?? "market",
  );
  const [synced, setSynced] = useState({ idle: IDLE, aave: AAVE });
  (
    window as unknown as { fixtureSync: (idle: string, aave: string) => void }
  ).fixtureSync = (nextIdle, nextAave) =>
    setSynced({ idle: BigInt(nextIdle), aave: BigInt(nextAave) });
  // As the app passes them: what each position can sell, less what open orders hold.
  const balances = {
    [idle.id]: synced.idle - held,
    [aave.id]: synced.aave,
  };
  return (
    <PositionSwapTicket
      config={config}
      sell={sell}
      buy={buy}
      select={(nextSell, nextBuy) => {
        setSell(nextSell);
        setBuy(nextBuy);
      }}
      amount={amount}
      setAmount={setAmount}
      mode={mode}
      setMode={setMode}
      balance={balances[sell.id] ?? 0n}
      balances={balances}
      heldByOrders={{ [idle.id]: held }}
      holdingOrders={{ [idle.id]: held ? [order] : [] }}
      cancelOrder={(id) => events.push({ cancel: id })}
      busy={false}
      opened
      open={() => {}}
      marketAvailable
      relayAvailable
      review={() => {}}
      expiry={{ amount: "30", unit: "minutes" } as never}
      setExpiry={() => {}}
      // The Private quotes tab, with no maker listed: it shares the Sell card.
      darkPool={{
        loaded: true,
        makers: [],
        account: true,
        asking: false,
        pick: () => {},
        askAgain: () => {},
        openMakers: () => {},
        fee: () => "0 USDC",
      }}
    />
  );
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <div className="app-shell">
      <div className="main-column">
        <div className="app-body">
          <main id="main-content">
            {view === "shield" ? (
              <ShieldPage
                tokens={["USDC", "DAI"]}
                shielded={{ USDC: Number(IDLE + AAVE) / 1e6, DAI: 0 }}
                wallet={{ USDC: 50, DAI: 0 }}
                events={[]}
                now={now}
                destinations={[{ address: WALLET, label: "Connected wallet" }]}
                funds={{ USDC: { decimals: 6, positions: funds } }}
                onDeposit={() => undefined}
                onWithdraw={(symbol, value, to, position) =>
                  events.push({ withdraw: { symbol, value, to, position } })
                }
                onCancelOrder={(id) => events.push({ cancel: id })}
              />
            ) : (
              <div style={{ maxWidth: 480, margin: "0 auto" }}>
                <Ticket />
              </div>
            )}
          </main>
        </div>
      </div>
    </div>
  </React.StrictMode>,
);
