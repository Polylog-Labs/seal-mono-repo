import type { BatchSlotState, InFlightRecord } from "@seal-pool/sdk/stark";
import { en } from "../../shared/i18n/core";
import type { Activity, Config, TokenSymbol } from "./types";
import type { ReviewChoice } from "./components/FundsReview";

/**
 * The relayer's batch route, as the app offers it (docs/hash-based/SPEC.md §B). A payment, a
 * link's claim or cancel, a collect, a reclaim or a withdrawal may wait in the relayer's queue
 * until enough of them pay for a batch together, for a lower fee than its own transaction. The
 * review offers it beside the direct route only where the deployment has batch settlement
 * (`Config.batchRoute`) and the relayer lists the action under `batch` in `/relay/info`
 * (`batchRelay` in seal-wallet.ts). Once queued, the action waits (`useBatchWaits`) until the
 * relayer settles it, or drops it unsettled, never charging it; "Send now" proves it again on the
 * direct route. Pure, apart from the types it names.
 */

/** Whether this deployment has the pool's batch settlement: local forks only, for now. */
export const batchRouteOffered = (
  config: Pick<Config, "batchRoute" | "preview">,
) => config.batchRoute === true && !config.preview;

/** How long a slot may wait for its batch, in whole minutes: "within 60 min". */
export const batchMinutes = (seconds: number) =>
  Math.max(1, Math.ceil(seconds / 60));

/** What a batched action's wait says, on hover of its "Settles" row and in its review. */
export const BATCH_TIP = en(
  "The relayer settles batched actions together once their fees cover the batch’s gas, so each pays less. Until then its funds stay held. If no batch forms in time, nothing is charged and the funds are free again.",
);

type ChoiceReview = NonNullable<ReviewChoice["options"][number]["review"]>;

/**
 * The review's choice of route: its own transaction now (the default, first), or a batch slot,
 * each with its fee from its own quote and when it settles. `onChange` is told whether the batch
 * is picked.
 */
export function settlementChoice({
  direct,
  batch,
  onChange,
}: {
  direct: { fee: string; review: ChoiceReview };
  batch: { fee: string; seconds: number; review: ChoiceReview };
  onChange: (batched: boolean) => void;
}): ReviewChoice {
  return {
    legend: en("When it settles"),
    options: [
      {
        id: "direct",
        label: en("Send now"),
        detail: en`${direct.fee} fee · settles in about a minute`,
        review: direct.review,
      },
      {
        id: "batch",
        label: en("Batched"),
        detail: en`${batch.fee} fee · cheaper, settles with other actions within ${batchMinutes(batch.seconds)} min`,
        review: batch.review,
      },
    ],
    onChange: (id) => onChange(id === "batch"),
  };
}

/** The batched route's "Settles" row, with why on hover. */
export const batchTerm = (seconds: number) => ({
  label: en("Settles"),
  value: en`Within ${batchMinutes(seconds)} min, in a batch`,
  title: BATCH_TIP,
});

/** The receipt of an action now waiting in a batch: never "complete" before it settles. */
export const batchQueuedResult = (until: string): [string, string, string] => [
  en("Waiting in a batch"),
  en("Queued"),
  en`It settles when the relayer has enough actions for a batch, by ${until}. Follow it in Activity, where you can also send it now for the normal fee.`,
];
/**
 * The review of sending a waiting batched action now: proved again on its own, for the normal
 * relay fee (`fee`, quoted fresh on the direct route); its batch slot is skipped, never charged.
 */
export const sendNowReview = (title: string, fee: string) => ({
  details: [{ label: en("Action"), value: title }],
  terms: [
    { label: en("Relay fee"), value: fee, emphasis: true },
    { label: en("Batch fee"), value: en("Not charged") },
  ],
  note: en(
    "It’s proved again and sent in its own transaction now, for the normal relay fee instead of the batch fee. Its batch slot is then skipped and never charged.",
  ),
});

/** What a batched action sent now says once it has: settled on its own, its slot never charged. */
export const sentNowResult = (): [string, string, string] => [
  en("Sent now"),
  en("Sent"),
  en(
    "It settled in its own transaction. Its batch slot is skipped and never charged.",
  ),
];

/** Said once a batched action has settled with its batch. */
export const batchSettledNotice = (title: string, amount: string) =>
  en`${title} settled with its batch: ${amount}.`;

/** Said on the receipt of a batched payment that comes with its link or file. */
export const BATCH_LINK_NOTICE = en(
  "The payment settles with its batch: the link works once it has.",
);

/** What this device keeps of an action it queued, by in-flight record id (`vault.batchSlots`). */
export interface BatchSlotLabel {
  /** What it is, in English: "Withdrawal". */
  title: string;
  /** "25 USDC". */
  amount: string;
  token: TokenSymbol;
  /** When it was queued (ms). */
  queuedAt: number;
  /** Unix seconds: after this its slot can no longer settle (the batch quote's deadline). */
  deadline: number;
  /**
   * The activity entry it records once it settles. Without an id, the settling transaction's
   * hash names it.
   */
  entry?: Omit<Activity, "id" | "txHash" | "timestamp"> & { id?: string };
  /** Sent on the direct route instead (`sendNow`): its wait is over. */
  sentNow?: true;
}

const ACTIVITY_KINDS: readonly string[] = [
  "deposit",
  "send",
  "receive",
  "reclaim",
  "withdraw",
  "combine",
  "swap",
];
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** This device's batch labels as saved: an entry that doesn't hold together is dropped. */
export function readBatchSlots(value: unknown): Record<string, BatchSlotLabel> {
  const slots: Record<string, BatchSlotLabel> = {};
  if (!isRecord(value)) return slots;
  for (const [id, label] of Object.entries(value)) {
    if (
      !/^0x[\da-f]{64}$/i.test(id) ||
      !isRecord(label) ||
      typeof label.title !== "string" ||
      typeof label.amount !== "string" ||
      typeof label.token !== "string" ||
      !Number.isFinite(label.queuedAt) ||
      !Number.isSafeInteger(label.deadline) ||
      ![undefined, true].includes(label.sentNow as never)
    )
      continue;
    const entry = label.entry;
    if (
      entry !== undefined &&
      (!isRecord(entry) ||
        !ACTIVITY_KINDS.includes(entry.kind as string) ||
        typeof entry.token !== "string" ||
        typeof entry.amount !== "string" ||
        (entry.id !== undefined && typeof entry.id !== "string"))
    )
      continue;
    slots[id] = structuredClone(label) as unknown as BatchSlotLabel;
  }
  return slots;
}

/** What a batched action is, when this device has no label for it (queued on another one). */
export function batchActionTitle(operation: InFlightRecord["operation"]) {
  switch (operation) {
    case "withdraw":
      return en("Withdrawal");
    case "direct":
      return en("Direct payment");
    case "claim":
      return en("Claim");
    case "reclaim":
      return en("Reclaim");
    default:
      return en("Payment");
  }
}

/**
 * Where a batched action stands: the relayer's state for its slot, `waiting` before the first
 * status is read, `unknown` when the relayer no longer lists it, `checking` when its status
 * couldn't be read just now.
 */
export type BatchWait = BatchSlotState | "waiting" | "unknown" | "checking";

export interface BatchWaitView {
  label: string;
  tone: "pending" | "done" | "ended";
  /** Sentences, in English, each shown with `say()`. */
  text: readonly string[];
  /** "Send now": prove it again on the direct route, for the normal fee. */
  sendNow: boolean;
  /** It ended without settling: the person may clear it. */
  dismiss: boolean;
}

const NOTHING_CHARGED = en(
  "Nothing was charged, and its funds are free again.",
);

/** Why the pool skipped a slot in its batch, from the relayer's `reason`. */
export function skipReasonText(reason?: string) {
  if (reason && /spent|nullifier/i.test(reason))
    return en("One of its notes was spent by another action first.");
  if (reason && /root/i.test(reason))
    return en("Its proof was made for a pool state that had changed.");
  if (reason && /expir|deadline/i.test(reason))
    return en("Its time ran out before its batch settled.");
  return en("The pool couldn’t settle it in its batch.");
}

/** What a batched action's wait shows: its state, what it means, and what can be done. */
export function batchWaitView(
  wait: BatchWait,
  { reason, until }: { reason?: string; until: string },
): BatchWaitView {
  switch (wait) {
    case "waiting":
    case "queued":
      return {
        label: en("Waiting for a batch"),
        tone: "pending",
        text: [
          en`It settles when the relayer has enough actions for a batch, by ${until}.`,
          en("Send it now to settle it at once, for the normal fee."),
        ],
        sendNow: true,
        dismiss: false,
      };
    case "checking":
      return {
        label: en("Waiting for a batch"),
        tone: "pending",
        text: [
          en(
            "Couldn’t read its status from the relayer just now. Trying again.",
          ),
          en`If it doesn’t settle by ${until}, its funds are free again.`,
        ],
        sendNow: true,
        dismiss: false,
      };
    case "aggregating":
      return {
        label: en("Batch being proved"),
        tone: "pending",
        text: [
          en(
            "The relayer is proving the batch this action is in. It settles in a few minutes.",
          ),
        ],
        sendNow: false,
        dismiss: false,
      };
    case "settling":
      return {
        label: en("Settling"),
        tone: "pending",
        text: [en("Its batch is being settled on chain.")],
        sendNow: false,
        dismiss: false,
      };
    case "settled":
      return {
        label: en("Settled"),
        tone: "done",
        text: [en("It settled on chain with its batch.")],
        sendNow: false,
        dismiss: false,
      };
    case "skipped":
      return {
        label: en("Not settled"),
        tone: "ended",
        text: [skipReasonText(reason), NOTHING_CHARGED],
        sendNow: true,
        dismiss: true,
      };
    case "released":
      return {
        label: en("Not settled"),
        tone: "ended",
        text: [
          en("The relayer dropped it, as no batch could settle it in time."),
          NOTHING_CHARGED,
        ],
        sendNow: true,
        dismiss: true,
      };
    case "expired":
      return {
        label: en("Not settled"),
        tone: "ended",
        text: [en("No batch formed before its time ran out."), NOTHING_CHARGED],
        sendNow: true,
        dismiss: true,
      };
    case "unknown":
      return {
        label: en("Not found"),
        tone: "ended",
        text: [
          en("The relayer no longer lists this action."),
          en`If it doesn’t settle by ${until}, its funds are free again.`,
        ],
        sendNow: true,
        dismiss: false,
      };
  }
}
