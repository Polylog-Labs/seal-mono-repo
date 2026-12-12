import React from "react";
import { createRoot } from "react-dom/client";
import {
  STATEMENT_FORMAT,
  STATEMENT_VERSION,
  type Statement,
  type StatementActivity,
  type StatementCheck,
  type StatementScreeningVerification,
} from "@seal-pool/sdk/stark";
import mock from "../../test-support/fork-deployment.ts";
import { StatementChecks, StatementView } from "../../src/components/StatementView";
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

/**
 * An AML report's contents as the app shows them: `?view=aml` (default) is More → AML with a
 * generated report under the two cards, as AmlPage and ReportGenerator lay it out; `?view=verify`
 * is /verify's view of a checked report, with the screening now beside the file's.
 * A canned statement and activity (synthetic, never verified): a sponsored deposit, a deposit
 * through a deposit address, moves into and out of an earning position, a swap, a reclaimable
 * payment beside a direct one, a payment received and a withdrawal with a relayer fee.
 * For browser tests; never imported by the application.
 */
applyAppearance(readAppearance());
const config = mock as unknown as Config;
const positions = config.sealPool!.positions;
const id = (symbol: string, mode: "idle" | "aave") =>
  positions.find((p) => p.symbol === symbol && p.mode === mode)!.id;
const usdc = id("USDC", "idle");
const usdcEarning = id("USDC", "aave");
const weth = id("WETH", "idle");
const funder = "0x04E7aD617B2f7c3b94e8A1C5D3a0f12E9bfaC8C6";
const exchange = "0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984";
const depositAddress = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const recipient = "0x7777777777777777777777777777777777777777";
const tx = (n: number) => `0x${n.toString(16).padStart(2, "0").repeat(32)}`;
const at = Date.UTC(2026, 11, 10, 10, 46) / 1000;
const tokens = (position: string, value: string) => ({ position, value, unit: "tokens" as const });
const shares = (position: string, value: string) => ({ position, value, unit: "shares" as const });

const statement: Statement = {
  format: STATEMENT_FORMAT,
  version: STATEMENT_VERSION,
  deployment: { chainId: String(config.chainId), pool: config.sealPool!.pool },
  issuedAt: at + 3600,
  asOf: { block: 7_412_345, hash: tx(0xab), time: at + 3000 },
  scope: { kind: "all" },
  audience: "Compliance team, Example Exchange",
  reference: "KYC-2026-1210-0042",
  account: { pk: tx(0x5e), address: "SEAL_EXAMPLEADDRESS" },
  notes: [],
  screening: {
    source: "eth-labels",
    revision: "0123456789abcdef0123456789abcdef01234567",
    checkedAt: (at + 3500) * 1000,
    addresses: [
      { address: funder, listed: false },
      { address: exchange, listed: false },
    ],
  },
  proofs: [],
};

const activity: StatementActivity = {
  rows: [
    {
      kind: "deposit",
      transaction: tx(1),
      block: 7_400_001,
      time: at - 86_400 * 3,
      out: [],
      in: [tokens(usdc, "5000000000")],
      funding: [{ address: funder, via: "sponsored" }],
      notes: [],
    },
    {
      kind: "deposit",
      transaction: tx(2),
      block: 7_400_100,
      time: at - 86_400 * 2,
      out: [],
      in: [tokens(usdc, "1250500000")],
      funding: [{ address: exchange, via: "deposit-address", depositAddress }],
      notes: [],
    },
    {
      kind: "conversion",
      transaction: tx(3),
      block: 7_400_200,
      time: at - 86_400 * 2 + 600,
      out: [tokens(usdc, "3200000000")],
      in: [shares(usdcEarning, "3198041354990000")],
      notes: [],
    },
    {
      kind: "swap",
      transaction: tx(4),
      block: 7_400_300,
      time: at - 86_400,
      out: [tokens(usdc, "1000000000")],
      in: [tokens(weth, "312456789012345678")],
      notes: [],
    },
    {
      kind: "sent",
      transaction: tx(5),
      block: 7_400_400,
      time: at - 7200,
      out: [tokens(usdc, "250000000")],
      in: [],
      reclaimable: [{ amount: tokens(usdc, "100000000"), status: "claimed", transaction: tx(9) }],
      notes: [],
    },
    {
      kind: "received",
      transaction: tx(6),
      block: 7_400_500,
      time: at - 3600,
      out: [],
      in: [tokens(usdc, "75250000")],
      notes: [],
    },
    {
      kind: "withdrawal",
      transaction: tx(7),
      block: 7_400_600,
      time: at,
      out: [tokens(usdc, "500000000")],
      in: [],
      recipient,
      fee: tokens(usdc, "1250000"),
      notes: [],
    },
  ],
  balances: [
    { position: usdc, shares: "1375750000", notes: [] },
    { position: usdcEarning, shares: "3198041354990000", notes: [] },
    { position: weth, shares: "312456789012345678", notes: [] },
  ],
  fundingAddresses: [funder, exchange],
};

const checks: StatementCheck[] = [
  { status: "verified", text: "The key proofs are valid for the account’s key." },
  { status: "verified", text: "Every entry and balance was derived again from the blockchain." },
];
const screening: StatementScreeningVerification = {
  addresses: [
    { address: funder, stated: false, now: false },
    { address: exchange, stated: false, now: false },
  ],
  now: { revision: "fedcba9876543210fedcba9876543210fedcba98", checkedAt: (at + 7200) * 1000 },
};

const view = (verified: boolean) => (
  <StatementView
    statement={statement}
    activity={activity}
    positions={positions}
    network={config.chainName}
    screening={verified ? screening : undefined}
  />
);

/** More → AML with a report made: ReportGenerator's two cards and its preview, beside the verifier. */
function AmlFixture() {
  return (
    <div className="aml-page" data-account="open">
      <div className="aml-columns">
        <div className="report-generator">
          <section className="panel aml-generate">
            <div className="aml-card-head">
              <span className="aml-card-icon" />
              <div>
                <h3>Generate report</h3>
                <p>Generate a PDF of your activity.</p>
              </div>
            </div>
          </section>
          <section className="panel report-preview" aria-labelledby="contents">
            <h3 id="contents">What your report contains</h3>
            {view(false)}
          </section>
        </div>
        <section className="panel aml-verify">
          <div className="aml-card-head">
            <span className="aml-card-icon" />
            <div>
              <h3>Verify a report</h3>
            </div>
          </div>
          <div className="statement-verifier">
            <label className="statement-drop">Choose a report</label>
            <p className="statement-privacy">No account needed. The file stays in this browser.</p>
          </div>
        </section>
      </div>
    </div>
  );
}

/** /verify after a check: the verdict, its checks and the statement. */
function VerifyFixture() {
  return (
    <div className="statement-verify-page">
      <div className="statement-verifier">
        <div className="statement-verdict valid" role="status">
          <strong>Verified</strong>
        </div>
        <StatementChecks checks={checks} />
        {view(true)}
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <div className="app-shell">
      <div className="main-column">
        <div className="app-body">
          <main id="main-content">
            {new URLSearchParams(location.search).get("view") === "verify" ? <VerifyFixture /> : <AmlFixture />}
          </main>
        </div>
      </div>
    </div>
  </React.StrictMode>,
);
