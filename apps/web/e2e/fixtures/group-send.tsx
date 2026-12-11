import React from "react";
import { createRoot } from "react-dom/client";
import { BATCH_TAG, type PositionActionRelay } from "@seal-pool/sdk/stark";
import mock from "../../test-support/fork-deployment.ts";
import { testXWingKey } from "../../test-support/xwing-key";
import {
  GroupSend,
  type GroupSendHost,
} from "../../src/components/transfers/GroupSend";
import { batchRelay, batchRoute, fundsRelay } from "../../src/seal-wallet";
import { contactAddressProblem } from "../../src/contacts";
import type { GroupNote } from "../../src/group-send";
import type { Config } from "../../src/types";
import "../../src/styles.css";
import "../../src/wallet-home.css";
import "../../src/ui-polish.css";
import "../../src/transaction-layout.css";
import "../../src/shell.css";
import "../../src/position-app.css";
import "../../src/components/funds-review.css";
import "../../src/components/shield/shield.css";
import "../../src/components/transfers/transfers.css";

/**
 * Several direct payments sent in one batch through the app's own group (`GroupSend`), quotes
 * (`batchRoute`, `batchRelay`, `fundsRelay`) and the relayer's queue (`GET /relay/batch`), under
 * whatever the test routes `https://intent.sealpool.app` to. The account is a stand-in: its free
 * notes are `?notes=` (USDC amounts, `*` for one no committed root holds yet), shares are USDC
 * units, and a send submits a placeholder proof for the slot it was quoted. What each send named
 * is listed under `data-testid="sent"`. Synthetic data for browser tests; never imported by the app.
 */
const RELAYER = "https://intent.sealpool.app";
const config = {
  ...mock,
  relayerUrl: RELAYER,
  relayerTransport: "private-queue",
  relayerSubmissionKey: testXWingKey("49"),
  sealPool: {
    ...mock.sealPool,
    batchSettlement: "0x00000000000000000000000000000000000000b5",
  },
} as unknown as Config;
const usdc = config.sealPool!.positions.find(
  (p) => p.symbol === "USDC" && p.mode === "idle",
)!;
const usd = (shares: bigint) =>
  `${(Number(shares) / 1e6).toLocaleString("en-US", { minimumFractionDigits: 2 })} USDC`;
const now = () => BigInt(Math.floor(Date.now() / 1000));
const notes: GroupNote[] = (
  new URLSearchParams(location.search).get("notes") ?? "30,12,10,10,2"
)
  .split(",")
  .map((amount, index) => ({
    cm: `0x${(index + 1).toString(16).padStart(64, "0")}`,
    shares: BigInt(Math.round(Number(amount.replace("*", "")) * 1e6)),
    index: index + 10,
    committed: !amount.endsWith("*"),
  }));
const proof = (relay: PositionActionRelay, batch: boolean) =>
  ({
    method: batch ? "batch" : "transact",
    proof: `0x${"11".repeat(64)}`,
    publicValues: `0x${"22".repeat(32)}`,
    recipient: "0x0000000000000000000000000000000000000000",
    relayer: relay.executor,
    fee: (relay.publicFee ?? 0n).toString(),
    actionHash: batch ? BATCH_TAG : `0x${"33".repeat(32)}`,
    memoHash: `0x${"44".repeat(32)}`,
    hint: `0x${"55".repeat(32)}`,
    expiry: Number(relay.deadline),
  }) as never;
const memo = `0x${"07".repeat(1502)}`;
const sent: unknown[] = [];
const until = (deadline: number) =>
  new Date(deadline * 1000).toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    timeZone: "UTC",
  });

async function main() {
  const route = await batchRoute(config, "transfer");
  if (!route) throw new Error("No batch route");
  const list = document.createElement("pre");
  list.dataset.testid = "sent";
  document.body.append(list);
  const log = (entry: unknown) => {
    sent.push(entry);
    list.textContent = JSON.stringify(sent);
  };
  const host: GroupSendHost = {
    symbol: "USDC",
    tiers: route.tiers,
    windows: route.windows,
    defaultTier: route.defaultTier,
    relayer: config,
    known: [],
    validate: (to) => contactAddressProblem(to, config.chainId),
    prepare: async (amounts) => ({
      notes,
      shares: amounts.map((amount) => BigInt(Math.round(Number(amount) * 1e6))),
    }),
    direct: async () => {
      const relay = await fundsRelay(config, "transfer", usdc.id, now());
      const shares = relay.fee?.shares ?? 0n;
      return { shares, text: usd(shares) };
    },
    quote: async (tier, window, fresh) => {
      const quoted = await batchRelay(config, "transfer", usdc.id, now(), {
        newRoot: fresh,
        tier,
        window: fresh ? 3600 : window,
        route,
      });
      const shares = quoted!.relay.fee?.shares ?? 0n;
      return { shares, text: usd(shares) };
    },
    send: async (row, slot, tier, window) => {
      const quoted = await batchRelay(config, "transfer", usdc.id, now(), {
        newRoot: slot.fresh,
        tier,
        window: slot.fresh ? 3600 : window,
        route,
      });
      const relay = quoted!.relay;
      const queued = await relay.submit("transfer", proof(relay, true), memo);
      if (!queued?.status) throw new Error("The relayer didn’t queue it");
      log({
        to: row.to,
        shares: row.shares.toString(),
        notes: slot.notes,
        fresh: slot.fresh,
        tier,
        window: relay.timeoutSeconds,
        quote: relay.quoteId,
      });
      return { deadline: Number(relay.deadline) };
    },
    sendNow: async (row) => {
      const relay = await fundsRelay(config, "transfer", usdc.id, now());
      await relay.submit("transfer", proof(relay, false), memo);
      log({ to: row.to, shares: row.shares.toString(), now: true });
    },
    until,
  };
  createRoot(document.getElementById("root")!).render(
    <React.StrictMode>
      <div className="app-shell transfers-page">
        <main style={{ padding: 16, maxWidth: 560, margin: "0 auto" }}>
          <section className="panel shield-card">
            <GroupSend host={host} close={() => {}} />
          </section>
        </main>
      </div>
    </React.StrictMode>,
  );
}
void main();
