import { en, say, t } from "../../shared/i18n/core";
import { useSyncExternalStore } from "react";
import type { TransactionProgress } from "@seal-pool/sdk/stark";
import type { ReviewStep } from "./components/ReviewSteps";
import { intentStatusDetail, type IntentStatus } from "./intent-status";
import { stepDurationText } from "./rfq-progress";

/**
 * A private action after its confirmation (a payment to a SEAL address, a payment link, a
 * withdrawal, a claim, a reclaim, a combine), step by step, as a swap's and a deposit's steps
 * are listed. Every step comes from something observed: the proof from the prover, the
 * relayer's answer to `POST /relay/submit` and its `GET /relay/status/{quote.id}`, the wallet's
 * own stages (`PositionWallet`'s `onTransactionProgress`), the account's sync seeing the action's
 * notes in the pool, and, for a payment to an address, its message in the relayer's memo store.
 * Pure, apart from the one store at the end that the app writes and the panel reads.
 */

/** A stage `PositionWallet` reports. */
export type WalletStage = Parameters<TransactionProgress>[0];

/**
 * Where the action stands:
 * - `proving`: preparing and proving on this device (and, first, a committed root if needed);
 * - `sending`: the proof is on its way to the relayer;
 * - `queued`: the relayer accepted it and has not sent its transaction yet;
 * - `signing`: the funding wallet's prompt is open;
 * - `broadcast`: its transaction is out, waiting for the chain;
 * - `syncing`: confirmed; the wallet's balance is being updated;
 * - `delivering`: confirmed; checking the relayer holds the payment's message;
 * - `done`.
 */
export type ActionStage =
  | "proving"
  | "sending"
  | "queued"
  | "signing"
  | "broadcast"
  | "syncing"
  | "delivering"
  | "done";

/** How the payment's message reached the memo store, or that it didn't. */
export type Delivery = "relayer" | "uploaded" | "missing";

export interface ActionProgress {
  /** Who sends the transaction: the relayer, or the funding wallet. */
  method: "relayer" | "wallet";
  chainId: number;
  /** A payment to a SEAL address: its last step is the delivery of its message. */
  delivery: boolean;
  /** The relayer it goes through, by its host. */
  relayer?: string;
  stage: ActionStage;
  /**
   * When each step started, in ms, by step index; the entry past the last step is when the action
   * finished. A step the action went past without a report stays undefined.
   */
  marks: (number | undefined)[];
  /** The proof this is: an action of several steps (a combine) proves once per step. */
  part: number;
  /** The relayer's status id (`quote.id`), once it accepted the action. */
  statusId?: string;
  /** The relayer's last status read. */
  relay?: IntentStatus;
  /** The last status read failed: the relayer couldn't be reached. The chain is still followed. */
  relayUnreachable?: boolean;
  /** The message the relayer was given with the action, for a payment to an address. */
  memo?: string;
  transactionHash?: string;
  delivered?: Delivery;
  /** The running step failed, with why. */
  failed?: { at: number; text: string; pending?: boolean };
}

type StepCopy = Omit<ReviewStep, "detail">;
const PROOF: StepCopy = {
  title: en("Proof generated"),
  running: en("Generating proof"),
  waiting: en("Generate proof"),
};
const CONFIRMED: StepCopy = {
  title: en("Confirmed on chain"),
  running: en("Waiting for confirmation"),
  waiting: en("Confirm on chain"),
};
/** Through the relayer: the proof, the relayer taking it, its transaction, the chain, delivery. */
export const RELAYED_STEPS: readonly StepCopy[] = [
  PROOF,
  {
    title: en("Accepted by the relayer"),
    running: en("Sending to the relayer"),
    waiting: en("Send to the relayer"),
  },
  {
    title: en("Transaction sent"),
    running: en("Relayer sending the transaction"),
    waiting: en("Relayer sends the transaction"),
  },
  CONFIRMED,
];
const DELIVERED: StepCopy = {
  title: en("Delivered to the recipient"),
  running: en("Checking delivery"),
  waiting: en("Deliver to the recipient"),
};
/** From the funding wallet: the proof, its signature, the chain, the balance. */
export const WALLET_STEPS: readonly StepCopy[] = [
  PROOF,
  {
    title: en("Signed in your wallet"),
    running: en("Confirm in your wallet"),
    waiting: en("Sign in your wallet"),
  },
  CONFIRMED,
  {
    title: en("Private balance updated"),
    running: en("Updating your private balance"),
    waiting: en("Update your private balance"),
  },
];

export function actionStepCopy(
  progress: Pick<ActionProgress, "method" | "delivery">,
): readonly StepCopy[] {
  if (progress.method === "wallet") return WALLET_STEPS;
  return progress.delivery ? [...RELAYED_STEPS, DELIVERED] : RELAYED_STEPS;
}

/** The step a stage runs; the number of steps once done. */
export function actionStepIndex(
  progress: Pick<ActionProgress, "method" | "delivery" | "stage">,
): number {
  const count = actionStepCopy(progress).length;
  if (progress.method === "wallet")
    switch (progress.stage) {
      case "proving":
        return 0;
      case "signing":
      case "sending":
      case "queued":
        return 1;
      case "broadcast":
        return 2;
      case "syncing":
      case "delivering":
        return 3;
      case "done":
        return count;
    }
  switch (progress.stage) {
    case "proving":
      return 0;
    case "sending":
    case "signing":
      return 1;
    case "queued":
      return 2;
    case "broadcast":
    case "syncing":
      return 3;
    case "delivering":
      return progress.delivery ? 4 : count;
    case "done":
      return count;
  }
}

/** The relayer's host, for its step: "intent.sealpool.app". */
export function relayerHost(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).host || undefined;
  } catch {
    return undefined;
  }
}

export function startActionProgress(
  start: Pick<ActionProgress, "method" | "chainId" | "delivery"> & {
    relayerUrl?: string;
  },
  now = Date.now(),
): ActionProgress {
  const marks: (number | undefined)[] = new Array(
    actionStepCopy(start).length + 1,
  );
  marks[0] = now;
  return {
    method: start.method,
    chainId: start.chainId,
    delivery: start.delivery && start.method === "relayer",
    relayer:
      start.method === "relayer" ? relayerHost(start.relayerUrl) : undefined,
    stage: "proving",
    marks,
    part: 1,
  };
}

const TX_HASH = /^0x[\da-f]{64}$/i;

/** Moves on to `stage`, never back, and marks when its step started. */
export function advanceAction(
  progress: ActionProgress,
  stage: ActionStage,
  detail: Partial<
    Pick<ActionProgress, "transactionHash" | "statusId" | "memo" | "delivered">
  > = {},
  now = Date.now(),
): ActionProgress {
  if (progress.failed) return progress;
  const hash =
    detail.transactionHash && TX_HASH.test(detail.transactionHash)
      ? detail.transactionHash
      : undefined;
  const kept = {
    ...progress,
    ...(hash ? { transactionHash: hash } : {}),
    ...(detail.statusId ? { statusId: detail.statusId } : {}),
    ...(detail.memo ? { memo: detail.memo } : {}),
    ...(detail.delivered ? { delivered: detail.delivered } : {}),
  };
  const next = actionStepIndex({ ...progress, stage });
  if (next < actionStepIndex(progress)) return kept;
  const marks = [...progress.marks];
  if (marks[next] === undefined) marks[next] = now;
  return {
    ...kept,
    stage,
    marks,
  };
}

/** A stage the wallet reports. A new proof after a sent one starts the next part of the action. */
export function walletStage(
  progress: ActionProgress,
  stage: WalletStage,
  now = Date.now(),
): ActionProgress {
  if (progress.failed) return progress;
  if (stage === "proving") {
    if (progress.stage === "proving") return progress;
    // The next step of the action: its own proof, relay and chain, from the start.
    const restarted = startActionProgress(
      { ...progress, relayerUrl: undefined },
      now,
    );
    return {
      ...restarted,
      relayer: progress.relayer,
      delivery: progress.delivery,
      part: progress.part + 1,
    };
  }
  switch (stage) {
    case "relay":
      return advanceAction(progress, "sending", {}, now);
    case "wallet":
      return advanceAction(progress, "signing", {}, now);
    // Through the relayer, the relayer's answer moves the steps (`relayAccepted`).
    case "confirming":
      return progress.method === "wallet"
        ? advanceAction(progress, "broadcast", {}, now)
        : progress;
    case "syncing":
      return progress.method === "wallet"
        ? advanceAction(progress, "syncing", {}, now)
        : progress;
    case "approve":
      return progress;
  }
}

/** Relayer stages after which the transaction is out. */
const SENT = new Set<IntentStatus["stage"]>([
  "broadcast",
  "confirming",
  "confirmed",
]);
/** Relayer stages that end the action without a transaction. */
const STOPPED = new Set<IntentStatus["stage"]>([
  "rejected",
  "expired",
  "reverted",
  "superseded",
]);

/** The relayer answered `POST /relay/submit`: it holds the action. */
export function relayAccepted(
  progress: ActionProgress,
  accepted: { statusId: string; transactionHash?: string; memo?: string },
  now = Date.now(),
): ActionProgress {
  return advanceAction(
    progress,
    accepted.transactionHash && TX_HASH.test(accepted.transactionHash)
      ? "broadcast"
      : "queued",
    accepted,
    now,
  );
}

/** A read of the relayer's status: it moves the steps on, or stops them where it refused. */
export function relayStatus(
  progress: ActionProgress,
  status: IntentStatus,
  now = Date.now(),
): ActionProgress {
  if (progress.failed || progress.method !== "relayer") return progress;
  const read = { ...progress, relay: status, relayUnreachable: false };
  if (STOPPED.has(status.stage))
    return failAction(read, intentStatusDetail(status), now);
  // A saved, signed transaction already has a hash before the first send.
  if (SENT.has(status.stage))
    return advanceAction(
      read,
      "broadcast",
      { transactionHash: status.transactionHash },
      now,
    );
  return read;
}

/** A status read that couldn't reach the relayer: said on the running step, nothing more. */
export function relayUnreachable(progress: ActionProgress): ActionProgress {
  return progress.failed || progress.relayUnreachable
    ? progress
    : { ...progress, relayUnreachable: true };
}

/** The account's sync saw the action's notes in the pool. */
export function actionConfirmed(
  progress: ActionProgress,
  transactionHash?: string,
  now = Date.now(),
): ActionProgress {
  return advanceAction(
    progress,
    progress.delivery ? "delivering" : "done",
    { transactionHash },
    now,
  );
}

/** A payment whose message the memo store doesn't hold: its recipient's account won't find it. */
export const UNDELIVERED = en(
  "The relayer doesn’t hold this payment’s message, so it may not reach them by itself. Send them the link or the file.",
);

/** The payment's message was found in the memo store, uploaded to it, or neither. */
export function actionDelivered(
  progress: ActionProgress,
  delivered: Delivery,
  now = Date.now(),
): ActionProgress {
  if (delivered === "missing")
    return failAction({ ...progress, delivered }, UNDELIVERED, now);
  return advanceAction(progress, "done", { delivered }, now);
}

export function failAction(
  progress: ActionProgress,
  text: string,
  now = Date.now(),
  pending = false,
): ActionProgress {
  return progress.failed || progress.stage === "done"
    ? progress
    : { ...progress, failed: { at: now, text, ...(pending && { pending }) } };
}

/** Neither done nor failed. */
export const actionRunning = (progress: ActionProgress | undefined) =>
  Boolean(progress && !progress.failed && progress.stage !== "done");

/** Past the proof: the relayer or the wallet holds the action, so it can't be cancelled. */
export const actionSent = (progress: ActionProgress | undefined) =>
  Boolean(progress && progress.stage !== "proving");

/** The relayer said to wait (a reason it gave), in a sentence for the running step. */
const relayReason = (status: IntentStatus | undefined) =>
  status?.reason ? say(intentStatusDetail(status)) : undefined;

/**
 * The list to show at `now`, and the index of the running (or failed) step; past the last step
 * once done. `proofDetail` is what the proof step says while it runs (its estimate).
 */
export function actionSteps(
  progress: ActionProgress,
  now = Date.now(),
  proofDetail?: string,
): { steps: ReviewStep[]; active: number; failed: boolean } {
  const copy = actionStepCopy(progress);
  const active = actionStepIndex(progress);
  const { marks, failed } = progress;
  const end = (index: number) => {
    for (let next = index + 1; next < marks.length; next++)
      if (marks[next] !== undefined) return marks[next];
    return undefined;
  };
  const relayed = progress.method === "relayer";
  const host = progress.relayer;
  const hash = progress.transactionHash;
  const short = hash && `${hash.slice(0, 10)}…${hash.slice(-8)}`;
  /** What a finished step says, besides how long it took. */
  const doneDetail = (index: number): string | undefined => {
    if (index === 0)
      return progress.part > 1
        ? t("Verified on this device · part {part}", { part: progress.part })
        : t("Verified on this device");
    if (relayed && index === 1) return host;
    if (relayed && index === 2) return short;
    if (index === copy.length - 1 && progress.delivered)
      return progress.delivered === "uploaded"
        ? t("Its message was uploaded from this device")
        : t("The relayer holds its message for them");
    return undefined;
  };
  /** What the running step is doing, besides how long it has taken. */
  const runningDetail = (index: number): string | undefined => {
    if (progress.relayUnreachable)
      return t(
        "The relayer couldn’t be reached just now. SEAL keeps checking the chain.",
      );
    if (index === 0) return proofDetail;
    if (relayed && index === 1) return host;
    if (relayed && index === 2)
      return (
        relayReason(progress.relay) ??
        (progress.relay?.stage === "signed"
          ? t("Signed · sending it to the network")
          : t("In the relayer’s queue"))
      );
    if (index === 2 || (relayed && index === 3))
      return progress.relay?.stage === "confirming" ||
        progress.relay?.stage === "confirmed"
        ? t("Included in a block · checking it on chain")
        : short
          ? t("Transaction {hash}", { hash: short })
          : undefined;
    return undefined;
  };
  const join = (...parts: (string | undefined)[]) =>
    parts.filter(Boolean).join(" · ") || undefined;
  const steps = copy.map((step, index): ReviewStep => {
    const started = marks[index];
    if (index < active) {
      const ended = end(index);
      return {
        ...step,
        detail: join(
          doneDetail(index),
          started !== undefined && ended !== undefined
            ? stepDurationText(ended - started)
            : undefined,
        ),
      };
    }
    if (index === active) {
      if (failed) return { ...step, detail: say(failed.text) };
      return {
        ...step,
        detail: join(
          runningDetail(index),
          started !== undefined && !(index === 0 && proofDetail)
            ? stepDurationText(now - started, true)
            : undefined,
        ),
      };
    }
    return { ...step };
  });
  return { steps, active, failed: Boolean(failed) };
}

/** The bar's share of the action done: whole steps, and the running proof's own share. */
export function actionFraction(
  progress: ActionProgress,
  proofFraction = 0,
): number {
  const count = actionStepCopy(progress).length;
  const active = actionStepIndex(progress);
  if (active >= count) return 1;
  const within = active === 0 ? Math.min(0.99, Math.max(0, proofFraction)) : 0;
  return (active + within) / count;
}

// The one action in progress, written by the app and the relayer's submission
// (`seal-wallet.ts`), and read by the panel.
let current: ActionProgress | undefined;
const listeners = new Set<() => void>();

export function readActionProgress() {
  return current;
}

export function setActionProgress(next: ActionProgress | undefined) {
  if (next === current) return;
  current = next;
  for (const listener of listeners) listener();
}

/** Applies `update` to the action in progress; none, nothing happens. */
export function updateActionProgress(
  update: (progress: ActionProgress) => ActionProgress,
) {
  if (current) setActionProgress(update(current));
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useActionProgress() {
  return useSyncExternalStore(
    subscribe,
    readActionProgress,
    readActionProgress,
  );
}
