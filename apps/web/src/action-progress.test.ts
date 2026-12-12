import { afterEach, describe, expect, it } from "vitest";
import {
  actionConfirmed,
  actionDelivered,
  actionFraction,
  actionRunning,
  actionSent,
  actionStepIndex,
  actionSteps,
  advanceAction,
  failAction,
  readActionProgress,
  relayAccepted,
  relayerHost,
  relayStatus,
  relayUnreachable,
  setActionProgress,
  startActionProgress,
  updateActionProgress,
  walletStage,
  type ActionProgress,
  type WalletStage,
} from "./action-progress";
import { readIntentStatus } from "./intent-status";

const HASH = `0x${"ab".repeat(32)}`;
const ID = "cd".repeat(32);
const MEMO = `0x${"01".repeat(1502)}`;
const relayed = (delivery = true, now = 0) =>
  startActionProgress(
    {
      method: "relayer",
      chainId: 11155111,
      delivery,
      relayerUrl: "https://intent.sealpool.app/",
    },
    now,
  );
const fromWallet = (now = 0) =>
  startActionProgress(
    { method: "wallet", chainId: 11155111, delivery: true },
    now,
  );
/** The stages `PositionWallet` reports, each at `ms`. */
const stages = (progress: ActionProgress, reported: [WalletStage, number][]) =>
  reported.reduce(
    (current, [stage, at]) => walletStage(current, stage, at),
    progress,
  );
/** Each step as the list reads it: its title (by state) and what it says. */
const view = (progress: ActionProgress, now: number, proofDetail?: string) => {
  const { steps, active, failed } = actionSteps(progress, now, proofDetail);
  return {
    active,
    failed,
    lines: steps.map((step, index) =>
      [
        index < active
          ? step.title
          : index === active
            ? step.running
            : step.waiting,
        step.detail,
      ]
        .filter(Boolean)
        .join(" — "),
    ),
  };
};
/** The relayer's `GET /relay/status/{id}` body at `stage`. */
const wire = (
  state: string,
  stage: string,
  revision: number,
  extra: Record<string, unknown> = {},
) => ({
  state,
  executionState: state,
  progress: {
    stage,
    revision,
    updatedAt: 100 + revision,
    attempt: 1,
    history: [{ stage, at: 100 + revision, revision }],
  },
  ...extra,
});

afterEach(() => setActionProgress(undefined));

describe("a relayed payment to a SEAL address", () => {
  it("lists the proof, the relayer, its transaction, the chain and delivery", () => {
    const start = relayed();
    expect(start.relayer).toBe("intent.sealpool.app");
    expect(view(start, 1_200, "42% estimated")).toEqual({
      active: 0,
      failed: false,
      lines: [
        "Generating proof — 42% estimated",
        "Send to the relayer",
        "Relayer sends the transaction",
        "Confirm on chain",
        "Deliver to the recipient",
      ],
    });
  });

  it("follows the wallet's stages, the relayer's answer and its status to delivery", () => {
    let progress = stages(relayed(), [
      ["proving", 0],
      ["relay", 5_500],
    ]);
    expect(progress.stage).toBe("sending");
    expect(actionSent(progress)).toBe(true);
    expect(view(progress, 5_700).lines.slice(0, 2)).toEqual([
      "Proof generated — Verified on this device · 5.5 s",
      "Sending to the relayer — intent.sealpool.app · 0 s",
    ]);
    // Accepted without a transaction yet: it waits in the relayer's queue.
    progress = relayAccepted(progress, { statusId: ID, memo: MEMO }, 5_900);
    expect(progress).toMatchObject({
      stage: "queued",
      statusId: ID,
      memo: MEMO,
    });
    // The wallet's own "confirming" doesn't move a relayed action: the relayer does.
    progress = walletStage(progress, "confirming", 5_901);
    expect(progress.stage).toBe("queued");
    expect(view(progress, 7_900).lines.slice(1, 3)).toEqual([
      "Accepted by the relayer — intent.sealpool.app · 0.4 s",
      "Relayer sending the transaction — In the relayer’s queue · 2 s",
    ]);
    // Waiting for a reason the relayer gives: the step says it.
    let status = readIntentStatus(
      wire("queued", "deferred", 2, { reason: "insufficient_balance" }),
    );
    progress = relayStatus(progress, status, 8_000);
    expect(view(progress, 8_000).lines[2]).toBe(
      "Relayer sending the transaction — The solver needs more ETH to pay gas. · 2 s",
    );
    status = readIntentStatus(
      wire("broadcast", "broadcast", 3, { transactionHash: HASH }),
      status,
    );
    progress = relayStatus(progress, status, 9_000);
    expect(progress).toMatchObject({
      stage: "broadcast",
      transactionHash: HASH,
    });
    expect(view(progress, 12_000).lines.slice(2, 4)).toEqual([
      "Transaction sent — 0xabababab…abababab · 3.1 s",
      "Waiting for confirmation — Transaction 0xabababab…abababab · 3 s",
    ]);
    // Mined, as the relayer sees it: the account's own sync still has the last word.
    status = readIntentStatus(wire("broadcast", "confirming", 4), status);
    progress = relayStatus(progress, status, 13_000);
    expect(view(progress, 13_000).lines[3]).toBe(
      "Waiting for confirmation — Included in a block · checking it on chain · 4 s",
    );
    progress = actionConfirmed(progress, undefined, 14_000);
    expect(progress.stage).toBe("delivering");
    expect(view(progress, 14_500).lines[4]).toBe("Checking delivery — 1 s");
    progress = actionDelivered(progress, "relayer", 15_000);
    expect(actionRunning(progress)).toBe(false);
    expect(view(progress, 15_000)).toEqual({
      active: 5,
      failed: false,
      lines: [
        "Proof generated — Verified on this device · 5.5 s",
        "Accepted by the relayer — intent.sealpool.app · 0.4 s",
        "Transaction sent — 0xabababab…abababab · 3.1 s",
        "Confirmed on chain — 5.0 s",
        "Delivered to the recipient — The relayer holds its message for them · 1.0 s",
      ],
    });
    expect(actionFraction(progress)).toBe(1);
  });

  it("goes straight to the transaction when the relayer answers with it", () => {
    const progress = relayAccepted(
      advanceAction(relayed(), "sending", {}, 1_000),
      { statusId: ID, transactionHash: HASH },
      1_400,
    );
    expect(progress.stage).toBe("broadcast");
    expect(actionStepIndex(progress)).toBe(3);
    expect(view(progress, 1_400).lines[2]).toBe(
      "Transaction sent — 0xabababab…abababab",
    );
  });

  it("never steps back on a late or out-of-order status", () => {
    let progress = relayAccepted(
      advanceAction(relayed(), "sending", {}, 1_000),
      { statusId: ID, transactionHash: HASH },
      1_400,
    );
    progress = relayStatus(
      progress,
      readIntentStatus(wire("queued", "deferred", 1)),
      2_000,
    );
    expect(progress.stage).toBe("broadcast");
    expect(progress.transactionHash).toBe(HASH);
  });

  it("says an upload from this device delivered it, and stops where nothing did", () => {
    const delivering = actionConfirmed(
      relayAccepted(advanceAction(relayed(), "sending", {}, 1), {
        statusId: ID,
        transactionHash: HASH,
      }),
      undefined,
      2,
    );
    expect(
      view(actionDelivered(delivering, "uploaded", 3), 3).lines[4],
    ).toMatch(/^Delivered to the recipient — Its message was uploaded/);
    const missing = actionDelivered(delivering, "missing", 3);
    expect(missing.failed?.text).toMatch(/Send them the link or the file\.$/);
    expect(view(missing, 3)).toMatchObject({ active: 4, failed: true });
  });
});

describe("a relayed action without a recipient", () => {
  it("ends once the chain confirms it: a link, a withdrawal, a claim or a reclaim", () => {
    let progress = relayAccepted(
      advanceAction(relayed(false), "sending", {}, 1_000),
      { statusId: ID, transactionHash: HASH },
      1_100,
    );
    expect(actionSteps(progress).steps).toHaveLength(4);
    progress = actionConfirmed(progress, undefined, 3_000);
    expect(progress.stage).toBe("done");
    expect(actionStepIndex(progress)).toBe(4);
  });
});

describe("a relayer failure", () => {
  it("marks the relayer step when the relayer couldn't be reached", () => {
    const sending = advanceAction(relayed(), "sending", {}, 5_000);
    const failed = failAction(
      sending,
      "The relayer is temporarily down",
      6_000,
    );
    expect(view(failed, 9_000)).toEqual({
      active: 1,
      failed: true,
      lines: [
        "Proof generated — Verified on this device · 5.0 s",
        "Sending to the relayer — The relayer is temporarily down",
        "Relayer sends the transaction",
        "Confirm on chain",
        "Deliver to the recipient",
      ],
    });
    // Nothing moves a failed action.
    expect(relayAccepted(failed, { statusId: ID })).toBe(failed);
    expect(walletStage(failed, "relay")).toBe(failed);
  });

  it("stops at the relayer's transaction step when it rejects the action", () => {
    const queued = relayAccepted(
      advanceAction(relayed(), "sending", {}, 1_000),
      { statusId: ID },
      1_200,
    );
    const rejected = relayStatus(
      queued,
      readIntentStatus(
        wire("rejected", "rejected", 2, { reason: "simulation_failed" }),
      ),
      3_000,
    );
    expect(rejected.failed?.text).toBe(
      "The contract rejected this intent during simulation. Review the action again.",
    );
    expect(view(rejected, 3_000)).toMatchObject({ active: 2, failed: true });
  });

  it("says when a status read couldn't reach the relayer, and clears it on the next read", () => {
    const queued = relayAccepted(
      advanceAction(relayed(), "sending", {}, 1_000),
      { statusId: ID },
      1_200,
    );
    const lost = relayUnreachable(queued);
    expect(lost.failed).toBeUndefined();
    expect(view(lost, 2_000).lines[2]).toMatch(
      /^Relayer sending the transaction — The relayer couldn’t be reached just now\. SEAL keeps checking the chain\./,
    );
    const back = relayStatus(
      lost,
      readIntentStatus(wire("queued", "queued", 2)),
      3_000,
    );
    expect(back.relayUnreachable).toBe(false);
  });
});

describe("an action the funding wallet sends", () => {
  it("lists the proof, the signature, the chain and the balance", () => {
    let progress = fromWallet();
    expect(progress.delivery).toBe(false);
    progress = stages(progress, [
      ["proving", 0],
      ["wallet", 4_000],
    ]);
    expect(view(progress, 5_000).lines).toEqual([
      "Proof generated — Verified on this device · 4.0 s",
      "Confirm in your wallet — 1 s",
      "Confirm on chain",
      "Update your private balance",
    ]);
    progress = stages(progress, [
      ["confirming", 9_000],
      ["syncing", 21_000],
    ]);
    expect(view(progress, 22_000).lines).toEqual([
      "Proof generated — Verified on this device · 4.0 s",
      "Signed in your wallet — 5.0 s",
      "Confirmed on chain — 12 s",
      "Updating your private balance — 1 s",
    ]);
    progress = actionConfirmed(progress, HASH, 23_000);
    expect(progress).toMatchObject({ stage: "done", transactionHash: HASH });
  });

  it("starts each later step of a combine at its own proof", () => {
    let progress = stages(fromWallet(), [
      ["proving", 0],
      ["wallet", 3_000],
      ["confirming", 4_000],
      ["syncing", 9_000],
    ]);
    progress = walletStage(progress, "proving", 10_000);
    expect(progress).toMatchObject({ stage: "proving", part: 2 });
    progress = walletStage(progress, "wallet", 13_000);
    expect(view(progress, 13_000).lines[0]).toBe(
      "Proof generated — Verified on this device · part 2 · 3.0 s",
    );
  });
});

describe("the proof step's share of the bar", () => {
  it("moves within the first step, and whole steps after", () => {
    const progress = relayed();
    expect(actionFraction(progress, 0.5)).toBeCloseTo(0.1);
    expect(actionFraction(progress, 1)).toBeCloseTo(0.198);
    expect(
      actionFraction(advanceAction(progress, "queued", {}, 1), 0.5),
    ).toBeCloseTo(0.4);
  });
});

describe("the store", () => {
  it("updates only an action in progress", () => {
    updateActionProgress((progress) => advanceAction(progress, "sending"));
    expect(readActionProgress()).toBeUndefined();
    setActionProgress(relayed());
    updateActionProgress((progress) => advanceAction(progress, "sending"));
    expect(readActionProgress()?.stage).toBe("sending");
  });

  it("names the relayer by its host", () => {
    expect(relayerHost("https://intent.sealpool.app")).toBe(
      "intent.sealpool.app",
    );
    expect(relayerHost("not a url")).toBeUndefined();
    expect(relayerHost(undefined)).toBeUndefined();
  });
});
