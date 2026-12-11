import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import mock from "../../test-support/fork-deployment.ts";
import { testXWingKey } from "../../test-support/xwing-key";
import { AutoCollectSetting } from "../../src/components/AutoCollectSetting";
import { AutoCollectStatus } from "../../src/components/AutoCollectStatus";
import { AccountNotification } from "../../src/components/AccountNotification";
import {
  actionConfirmed,
  setActionProgress,
  startActionProgress,
  updateActionProgress,
  useActionProgress,
  walletStage,
} from "../../src/action-progress";
import { useRelayStatus } from "../../src/use-relay-status";
import { fundsRelay } from "../../src/seal-wallet";
import {
  collectWaits,
  useAutoCollect,
  useAutoCollectPreference,
} from "../../src/use-auto-collect";
import {
  collectStatusText,
  readSchedule,
  type CollectSchedule,
} from "../../src/auto-collect";
import { say, t } from "../../../shared/i18n/core";
import type { Config } from "../../src/types";
import "../../src/styles.css";
import "../../src/wallet-home.css";
import "../../src/ui-polish.css";
import "../../src/transaction-layout.css";
import "../../src/shell.css";
import "../../src/position-app.css";

/**
 * Received reclaimable payments collected on their own, through the app's own collector
 * (`useAutoCollect`, auto-collect.ts), relay (`fundsRelay`, followed on the steps), status line
 * (`AutoCollectStatus`), setting and notice. The relayer is whatever the test routes
 * `https://intent.sealpool.app` to; its quote's fee is the claim fee. What the account holds is
 * kept in localStorage, as the vault keeps the schedule, so a reload sees the same payments:
 * `window.__pay(nf, shares)` adds a payment. A claim the relayer accepts is confirmed at once and
 * adds the payment less the fee to the balance. Synthetic data for browser tests; never imported
 * by the app.
 */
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
type Held = { nf: string; value: string };
const load = <T,>(key: string, fallback: T): T =>
  JSON.parse(localStorage.getItem(key) ?? "null") ?? fallback;
const store = (key: string, value: unknown) =>
  localStorage.setItem(key, JSON.stringify(value));
const usd = (shares: bigint) =>
  `${(Number(shares) / 1e6).toLocaleString("en-US", { minimumFractionDigits: 2 })} USDC`;

declare global {
  interface Window {
    __pay(nf: string, shares: string): void;
  }
}

function Fixture() {
  const [, render] = useState(0);
  const progress = useActionProgress();
  useRelayStatus(config, progress);
  const setting = useAutoCollectPreference();
  const [notice, setNotice] = useState<string>();
  const held = load<Held[]>("fixture:held", []);
  const balance = BigInt(load<string>("fixture:balance", "0"));
  const [synced, setSynced] = useState(1);
  window.__pay = (nf, shares) => {
    store("fixture:held", [
      ...load<Held[]>("fixture:held", []),
      { nf, value: shares },
    ]);
    setSynced((n) => n + 1);
  };
  const quote = async () => {
    const relay = await fundsRelay(
      config,
      "transfer",
      usdc.id,
      BigInt(Math.floor(Date.now() / 1000)),
    );
    return relay.fee!.shares;
  };
  const collector = useAutoCollect(
    {
      read: () => readSchedule(load<CollectSchedule>("fixture:schedule", {})),
      write: (schedule) => store("fixture:schedule", schedule),
      pending: () =>
        load<Held[]>("fixture:held", []).map((n) => ({
          nf: n.nf,
          value: BigInt(n.value),
        })),
      enabled: () => setting.enabled,
      ready: () => true,
      quote,
      collect: async (payment) => {
        setActionProgress(
          startActionProgress({
            method: "relayer",
            chainId: config.chainId,
            delivery: false,
            relayerUrl: config.relayerUrl,
          }),
        );
        updateActionProgress((p) => walletStage(p, "proving"));
        const relay = await fundsRelay(
          config,
          "transfer",
          usdc.id,
          BigInt(Math.floor(Date.now() / 1000)),
        );
        updateActionProgress((p) => walletStage(p, "relay"));
        const sent = await relay.submit(
          "transfer",
          {
            proof: `0x${"11".repeat(64)}`,
            publicValues: `0x${"22".repeat(32)}`,
            recipient: "0x0000000000000000000000000000000000000000",
            relayer: relay.executor,
            fee: relay.fee!.shares.toString(),
            actionHash: `0x${"33".repeat(32)}`,
            memoHash: `0x${"44".repeat(32)}`,
            hint: payment.nf,
            expiry: Number(relay.deadline),
          } as never,
          `0x${"07".repeat(1502)}`,
        );
        updateActionProgress((p) => actionConfirmed(p, sent?.transactionHash));
        store(
          "fixture:held",
          load<Held[]>("fixture:held", []).filter((n) => n.nf !== payment.nf),
        );
        store(
          "fixture:balance",
          (
            BigInt(load<string>("fixture:balance", "0")) +
            payment.value -
            relay.fee!.shares
          ).toString(),
        );
        setActionProgress(undefined);
        return sent?.transactionHash;
      },
      stillPending: async ({ nf }) =>
        load<Held[]>("fixture:held", []).some((n) => n.nf === nf),
      waits: collectWaits,
      now: Date.now,
      changed: () => render((n) => n + 1),
      collected: (payment) =>
        setNotice(
          `Payment collected: ${usd(payment.value)} is in your balance.`,
        ),
    },
    "account",
    synced,
  );
  const schedule = readSchedule(load<CollectSchedule>("fixture:schedule", {}));
  return (
    <div className="app-shell">
      <main style={{ padding: 16, maxWidth: 900, margin: "0 auto" }}>
        {notice && (
          <AccountNotification
            message={notice}
            dismiss={() => setNotice(undefined)}
          />
        )}
        <p data-testid="balance">{usd(balance)}</p>
        {collector.running && (
          <AutoCollectStatus progress={progress} proofs={[]} />
        )}
        <section className="panel" aria-label={t("Your transfers")}>
          <ul>
            {held.map((n) => {
              const detail = setting.enabled
                ? collectStatusText(
                    schedule[n.nf],
                    collector.running === n.nf,
                    Date.now(),
                  )
                : undefined;
              return (
                <li key={n.nf} data-nf={n.nf}>
                  <strong>{usd(BigInt(n.value))}</strong> {t("Available")}
                  {detail && <small> {say(detail)}</small>}
                </li>
              );
            })}
          </ul>
        </section>
        <section className="panel settings-panel">
          <AutoCollectSetting />
        </section>
      </main>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Fixture />
  </React.StrictMode>,
);
