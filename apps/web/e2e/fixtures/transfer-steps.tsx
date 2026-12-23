import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { PositionActionRelay } from "@seal-pool/sdk/stark";
import mock from "../../test-support/fork-deployment.ts";
import { testXWingKey } from "../../test-support/xwing-key";
import { ActionReview } from "../../src/components/FundsReview";
import { ActionSteps } from "../../src/components/ActionSteps";
import { Modal } from "../../src/components/Modal";
import type { ProofTiming } from "../../src/components/ProofStatus";
import {
  actionSent,
  setActionProgress,
  startActionProgress,
  updateActionProgress,
  useActionProgress,
  walletStage,
} from "../../src/action-progress";
import { useRelayStatus } from "../../src/use-relay-status";
import { confirmAction } from "../../src/payment-delivery";
import { fundsRelay, memoStoreFor } from "../../src/seal-wallet";
import { errorText } from "../../src/errors";
import { paymentTerms } from "../../src/send-fees";
import { applyAppearance, readAppearance } from "../../src/use-theme";
import { say, t } from "../../../shared/i18n/core";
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
import "../../src/position-app.css";

/**
 * A payment of 100 USDC to a SEAL address after Confirm payment, in the Transfers panel, through
 * the app's own steps (`action-progress.ts`, `ActionSteps`), relay (`fundsRelay`, which follows its
 * submission), status reads (`useRelayStatus`) and delivery check (`deliverMemo`). The relayer is
 * whatever the test routes `https://intent.sealpool.app` to. What `PositionWallet` would report
 * the test drives through `window.__action`:
 * - `prove(phase)`, `proved()`: the proof on this device;
 * - `relay()`: the wallet hands the proof to the relayer (`POST /relay/submit`);
 * - `sign()`, `sent()`, `synced()`: the funding wallet's prompt, its transaction, the balance;
 * - `landed()`: the account's sync saw the payment in the pool, then delivery is checked.
 * `?method=wallet` sends it from the funding wallet; `&delivery=0` is a payment with no recipient
 * to deliver to (a link, a withdrawal). Synthetic data for browser tests; never imported by the app.
 */
applyAppearance(readAppearance());
const params = new URLSearchParams(location.search);
const method = params.get("method") === "wallet" ? "wallet" : "relayer";
const delivery = params.get("delivery") !== "0";
const RELAYER = "https://intent.sealpool.app";
const config = {
  ...mock,
  relayerUrl: RELAYER,
  relayerTransport: "private-queue",
  relayerSubmissionKey: testXWingKey("49"),
} as unknown as Config;
const usdc = config.sealPool!.positions.find(
  (p) => p.symbol === "USDC" && p.mode === "idle",
)!;
const MEMO = `0x${"07".repeat(1502)}`;
const format = (value: bigint) =>
  `${(Number(value) / 1e6).toLocaleString("en-US", { minimumFractionDigits: 2 })} USDC`;
const review = {
  title: "Review direct payment",
  symbol: "USDC" as TokenSymbol,
  amount: "100.00 USDC",
  details: [
    { label: "From", value: "USDC · Idle" },
    { label: "To", value: "SEAL_example" },
    { label: "Arrives", value: "Direct · final, nothing to claim" },
  ],
  terms: [
    ...paymentTerms({
      receive: 100_000000n,
      relayFee: method === "relayer" ? 50_000n : undefined,
      format,
    }),
    { label: "Proof", value: "Generated on this device" },
  ],
  note: "Final once it confirms: it arrives in their balance with nothing to claim.",
  summaryTitle: "Payment terms",
  network: "Sepolia",
};

declare global {
  interface Window {
    __action: {
      prove(phase: "loading" | "proving"): void;
      proved(): void;
      relay(): Promise<void>;
      sign(): void;
      sent(): void;
      synced(): void;
      landed(): Promise<void>;
    };
  }
}

function Fixture() {
  const progress = useActionProgress();
  useRelayStatus(config, progress);
  const [proofs, setProofs] = useState<ProofTiming[]>([]);
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);
  const [relay, setRelay] = useState<PositionActionRelay>();
  useEffect(() => {
    setActionProgress(
      startActionProgress({
        method,
        chainId: config.chainId,
        delivery,
        relayerUrl: config.relayerUrl,
      }),
    );
    // As the review does before Confirm: the relayer's quote, which the proof binds.
    if (method === "relayer")
      void fundsRelay(
        config,
        "transfer",
        usdc.id,
        BigInt(Math.floor(Date.now() / 1000)),
      )
        .then(setRelay)
        .catch((failure) => setError(errorText(failure)));
  }, []);
  useEffect(() => {
    // The real review enables Confirm only once the relay quote is ready.
    if (method === "relayer" && !relay) return;
    const stage = (name: Parameters<typeof walletStage>[1]) =>
      updateActionProgress((current) => walletStage(current, name));
    const proof = (
      status: ProofTiming["status"],
      phase?: ProofTiming["phase"],
    ) =>
      setProofs([
        {
          id: "proof",
          status,
          phase,
          elapsedMs: status === "complete" ? 5_500 : 0,
          provingElapsedMs: phase === "proving" ? 0 : undefined,
          estimatedComputeMs: 6_000,
          threads: 8,
          observedAt: performance.now(),
        },
      ]);
    window.__action = {
      prove: (phase) => {
        stage("proving");
        proof("generating", phase);
      },
      proved: () => proof("complete", "proving"),
      relay: async () => {
        stage("relay");
        try {
          await relay!.submit(
            "transfer",
            {
              proof: `0x${"11".repeat(64)}`,
              publicValues: `0x${"22".repeat(32)}`,
              recipient: "0x0000000000000000000000000000000000000000",
              relayer: relay!.executor,
              fee: "50000",
              actionHash: `0x${"33".repeat(32)}`,
              memoHash: `0x${"44".repeat(32)}`,
              hint: `0x${"55".repeat(32)}`,
              expiry: Number(relay!.deadline),
            } as never,
            MEMO,
          );
        } catch (failure) {
          setError(errorText(failure));
        }
      },
      sign: () => stage("wallet"),
      sent: () => stage("confirming"),
      synced: () => stage("syncing"),
      landed: async () => {
        // As confirmReview does: confirmed, then the memo store is read for the payment's
        // message, and written from here if it lacks it. Reads 0.2 s apart here, not 1.5 s.
        await confirmAction(() => memoStoreFor(config), undefined, {
          gapMs: 200,
        });
        setDone(true);
      },
    };
  }, [relay]);
  if (!progress) return null;
  // As PositionApp: a failed action shows in the request's status, its steps saying why.
  const failed = Boolean(error && progress.failed);
  const steps = (
    <ActionSteps
      progress={progress}
      proofs={proofs}
      controls={
        !actionSent(progress) && !done ? (
          <button
            type="button"
            className="button secondary cancel-proof-button"
          >
            {t("Cancel proof generation")}
          </button>
        ) : undefined
      }
      actions={
        failed && (
          <>
            <button type="button" className="button primary full-width">
              {t("Try again")}
            </button>
            <button type="button" className="button secondary full-width">
              {t("Connect a wallet to send it yourself")}
            </button>
          </>
        )
      }
    />
  );
  return (
    <div className="app-shell">
      <main style={{ padding: 16, maxWidth: 1100, margin: "0 auto" }}>
        <Modal
          title={failed ? "Request status" : "Processing transaction"}
          compact
          close={() => {}}
          className="account-dialog transaction-modal position-action-modal funds-modal"
        >
          {failed ? (
            <div className="position-dialog-content">
              {steps}
              <button className="button secondary">
                {t("Back to details")}
              </button>
            </div>
          ) : (
            <ActionReview review={review} busy progress={steps} />
          )}
        </Modal>
        {error && !failed && (
          <p role="alert" className="position-request-copy">
            {say(error)}
          </p>
        )}
      </main>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Fixture />
  </React.StrictMode>,
);
