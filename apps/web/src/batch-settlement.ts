import type {
  BatchSlotState,
  BatchTier,
  BatchWindow,
  InFlightRecord,
} from "@seal-pool/sdk/stark";
import { en } from "../../shared/i18n/core";
import type { AmountRounding } from "./token-amount";
import type { Activity, Config, TokenSymbol } from "./types";
import type { ReviewChoice } from "./components/FundsReview";

/**
 * The relayer's batch route, as the app offers it (docs/hash-based/SPEC.md §B). A payment, a
 * link's claim or cancel, a collect, a reclaim or a withdrawal may wait in the relayer's queue
 * until enough of them pay for a batch together, for a lower fee than its own transaction. The
 * review offers it beside the direct route (`SettlementOffer`) only where the deployment names
 * its batch settlement contract (`sealPool.batchSettlement`) and the relayer lists the action
 * under `batch` in `/relay/info` (`batchRoute` in seal-wallet.ts). A slot picks how long it may
 * wait (`BATCH_WINDOWS`: 1, 4 or 12 hours) and its fee tier (`BATCH_TIERS`: its share of a batch
 * of 4, 8 or 16), each tier's fee from its own quote, all from one relayer answer
 * (`batchRelays`). Once queued, the action waits (`useBatchWaits`) until the relayer settles it,
 * or drops it unsettled, never charging it; "Send now" proves it again on the direct route. Pure,
 * apart from the types it names.
 */

/**
 * Whether this deployment settles batches: its pool section names the `BatchSettlement` contract
 * the relayer's batch route settles through. Never in a preview, nor without a relayer.
 */
export const batchRouteOffered = (
  config: Pick<Config, "sealPool" | "preview" | "relayerUrl">,
) =>
  Boolean(config.sealPool?.batchSettlement && config.relayerUrl) &&
  !config.preview;

/** How long a slot may wait for its batch, in whole minutes: "within 60 min". */
export const batchMinutes = (seconds: number) =>
  Math.max(1, Math.ceil(seconds / 60));

/** A wait as the review says it: "1 hour", "4 hours", "12 hours". */
export const windowText = (window: BatchWindow) =>
  window === 3600
    ? en("1 hour")
    : window === 14400
      ? en("4 hours")
      : en("12 hours");
/** A wait's short name, on its button: "1 h". */
export const windowShort = (window: BatchWindow) =>
  window === 3600 ? en("1 h") : window === 14400 ? en("4 h") : en("12 h");

/** A duration, roughly: "25 min", "2 h". */
export function aboutText(seconds: number) {
  const minutes = Math.max(1, Math.round(seconds / 60));
  if (minutes < 90) return en`${minutes} min`;
  return en`${Math.round(minutes / 60)} h`;
}

/** What a batched action's wait says, on hover of its "Settles" row and in its review. */
export const BATCH_TIP = en(
  "The relayer settles batched actions together once their fees cover the batch’s gas, so each pays less. Until then its funds stay held. If no batch forms in time, nothing is charged and the funds are free again.",
);

/**
 * The fee tiers as the review names them, under "Cheaper if you can wait": Standard (8, the
 * default), Saver (16, the cheapest per slot, waiting for the most others) and Group (4, which
 * settles soonest: for several of one's own sends, which together fill it).
 */
export const TIER_NAMES: Record<BatchTier, { label: string; detail: string }> =
  {
    8: { label: en("Standard"), detail: en("Shares a batch of 8") },
    16: {
      label: en("Saver"),
      detail: en("Cheapest: shares a batch of 16, so it may wait longer"),
    },
    4: {
      label: en("Group"),
      detail: en("Shares a batch of 4: for several of your own sends"),
    },
  };
/** The order the review lists the tiers in: the default, the cheapest, then Group. */
export const TIER_ORDER: readonly BatchTier[] = [8, 16, 4];

export type ChoiceReview = NonNullable<
  ReviewChoice["options"][number]["review"]
>;

/** One batch slot quoted for the review: its tier and wait, its own fee and what it changes. */
export interface BatchQuoteView {
  tier: BatchTier;
  window: BatchWindow;
  /** Its fee, as the review shows it. */
  fee: string;
  /** The whole percent it saves on the direct fee: 0 or less when it saves nothing. */
  saving: number;
  /** Unix seconds: its deadline, the latest it settles. */
  deadline: number;
  review: ChoiceReview;
}

/** The whole percent `batch` saves on `direct`, rounded down: 0 or less when it saves nothing. */
export function savingPercent(direct: bigint, batch: bigint) {
  if (direct <= 0n) return 0;
  return Number(((direct - batch) * 100n) / direct);
}

/**
 * The review's choice of when an action settles (`SettlementPicker`): its own transaction now,
 * or a batch slot of a tier and wait, each fee from its own quote (`quote`, read when the slot is
 * shown from the relayer's one answer for every slot). `onChange` is told the slot picked, or
 * undefined for its own transaction.
 */
export interface SettlementOffer {
  direct: { fee: string; review: ChoiceReview };
  /** The immediate option, in English, named for the action: "Claim now"; "Send now" if absent. */
  now?: string;
  /** The relayer's tiers and waits (`/relay/info`), and the waits this action may take. */
  tiers: readonly BatchTier[];
  windows: readonly BatchWindow[];
  defaultTier: BatchTier;
  /**
   * Its notes are newer than every committed root: the slot names the pool's current root, which
   * stays good only until the next leaf lands, so it may wait an hour at most.
   */
  freshRoot?: boolean;
  /** The deployment whose relayer's queue (`GET /relay/batch`) the choice reads. */
  relayer: Pick<Config, "chainId" | "relayerUrl" | "sealPool" | "preview">;
  quote(tier: BatchTier, window: BatchWindow): Promise<BatchQuoteView>;
  onChange(slot: BatchQuoteView | undefined): void;
  /** A deadline (Unix seconds) as the review says it: "9:40 PM". */
  until?: (deadline: number) => string;
}

/** The waits an action may take: an hour at most over the pool's current root. */
export const slotWindows = (
  windows: readonly BatchWindow[],
  freshRoot: boolean,
): BatchWindow[] => windows.filter((window) => !freshRoot || window === 3600);

/**
 * `quote`, asked at most once per tier and wait: the review shows each tier's fee at the wait
 * picked, and a quote is remade only after it fails.
 */
export function quoteBook(
  quote: (tier: BatchTier, window: BatchWindow) => Promise<BatchQuoteView>,
) {
  const asked = new Map<string, Promise<BatchQuoteView>>();
  return (tier: BatchTier, window: BatchWindow) => {
    const key = `${tier}:${window}`;
    let found = asked.get(key);
    if (!found) {
      found = quote(tier, window).catch((error: unknown) => {
        asked.delete(key);
        throw error;
      });
      asked.set(key, found);
    }
    return found;
  };
}

/** The batched route's "Settles" row, with why on hover. */
export const batchTerm = (window: BatchWindow) => ({
  label: en("Settles"),
  value: en`Within ${windowText(window)}, in a batch`,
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

/** Said on the receipt of a batched payment that comes with its link or file: good news. */
export const BATCH_LINK_NOTICE = en(
  "Added to a batch. The link works once the batch settles; follow it in Activity.",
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
  /** Its fee tier and wait, for its queue's forecast; absent from labels saved before tiers. */
  tier?: BatchTier;
  window?: BatchWindow;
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
      ![undefined, true].includes(label.sentNow as never) ||
      ![undefined, 4, 8, 16].includes(label.tier as never) ||
      ![undefined, 3600, 14400, 43200].includes(label.window as never)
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

/** A wait still in the queue, before its batch is under way. */
export const QUEUED_BATCH_WAITS: readonly BatchWait[] = [
  "waiting",
  "queued",
  "checking",
];
/** A wait in a batch under way: proved, then settled on chain. */
export const UNDER_WAY_BATCH_WAITS: readonly BatchWait[] = [
  "aggregating",
  "settling",
];
/** Whether a wait is still pending: queued, or in a batch under way. */
export const isPendingBatchWait = (wait: BatchWait) =>
  QUEUED_BATCH_WAITS.includes(wait) || UNDER_WAY_BATCH_WAITS.includes(wait);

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

/**
 * The relayer says it ended, but holds a proof that stays valid until its deadline. Said of a slot
 * an earlier build released early, freeing its notes.
 */
const couldStillSettle = (until: string) =>
  en`The relayer could still settle it until ${until}. Sending it now can’t pay twice, but starting it again before then could.`;

/**
 * The relayer says it ended, but the pool can still settle it until its deadline (SPEC §B.4
 * Retries): its notes stay held until then (#380).
 */
const stillHeld = (until: string) => [
  en`Nothing has been charged. It could still settle until ${until}, so its funds stay held until then.`,
  en(
    "Send it now to settle it at once, for the normal fee. It spends the same funds, so it can’t pay twice.",
  ),
];

/**
 * Where a batched action's record stands on this device: `open` while it holds its notes (the
 * chain hasn't settled it, replaced it or passed its deadline), `released` when an earlier build
 * freed its notes before its deadline, `ended` once the chain decided it.
 */
export type BatchSlotHold = "open" | "released" | "ended";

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

/** Why the relayer released a slot it had queued, from its `reason`. */
export function releaseReasonText(reason?: string) {
  if (reason === "root_changed")
    return en(
      "Another action changed the pool before the relayer could record the state its proof was made for.",
    );
  if (reason === "payout_failed")
    return en("Its token wouldn’t pay out to its recipient.");
  if (reason === "invalid_proof" || reason === "aggregation_failed")
    return en("The relayer couldn’t add its proof to a batch.");
  return en("The relayer dropped it, as no batch could settle it in time.");
}

/** What a batched action's wait shows: its state, what it means, and what can be done. */
export function batchWaitView(
  wait: BatchWait,
  {
    reason,
    until,
    hold = "open",
  }: { reason?: string; until: string; hold?: BatchSlotHold },
): BatchWaitView {
  // The relayer's word that it ended unsettled, said of a slot that can still settle.
  const unsettled = (why: string): BatchWaitView =>
    hold === "open"
      ? {
          label: en("Not settled yet"),
          tone: "pending",
          text: [why, ...stillHeld(until)],
          sendNow: true,
          dismiss: false,
        }
      : {
          label: en("Not settled"),
          tone: "ended",
          text:
            hold === "released"
              ? [why, NOTHING_CHARGED, couldStillSettle(until)]
              : [why, NOTHING_CHARGED],
          sendNow: true,
          dismiss: true,
        };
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
      return unsettled(skipReasonText(reason));
    case "released":
      return unsettled(releaseReasonText(reason));
    case "expired":
      // Past its deadline the pool can't settle it: once the chain says so, nothing holds it.
      return hold === "open"
        ? unsettled(en("No batch formed before its time ran out."))
        : {
            label: en("Not settled"),
            tone: "ended",
            text: [
              en("No batch formed before its time ran out."),
              NOTHING_CHARGED,
            ],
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

/** What a batched spend is, for the sentence that says what it holds. */
export type HoldingSpend = "payment" | "link" | "withdrawal";

/**
 * What a batch slot holds of the balance while it waits, as the swap's review says an order's
 * (`orderPreparation`'s `held`): a slot spends whole notes, so it holds their total (`whole`)
 * until its batch settles or times out, by `until`, and its change (`whole` less the amount and
 * the fee) comes back then. `free` is what stays spendable meanwhile. Token units, formatted by
 * `text`: what it holds and returns to the nearest, what stays spendable down.
 */
export function slotHold({
  spend,
  whole,
  change,
  free,
  until,
  text,
}: {
  spend: HoldingSpend;
  whole: bigint;
  change: bigint;
  free: bigint;
  until: string;
  text: (units: bigint, rounding: AmountRounding) => string;
}): { terms: { label: string; value: string }[]; note: string } {
  const held = text(whole, "nearest");
  const back = text(change, "nearest");
  return {
    terms: [
      {
        label: en("Held until it settles"),
        value: en`${held} · ${back} returns after`,
      },
      {
        label: en("Still spendable"),
        value: text(free > 0n ? free : 0n, "down"),
      },
    ],
    note:
      spend === "payment"
        ? en`This payment holds ${held} of your balance until its batch settles or times out (${until}); ${back} of it comes back then.`
        : spend === "link"
          ? en`This payment link holds ${held} of your balance until its batch settles or times out (${until}); ${back} of it comes back then.`
          : en`This withdrawal holds ${held} of your balance until its batch settles or times out (${until}); ${back} of it comes back then.`,
  };
}

/** Said on a single payment's batched review, beside the way to Send to several. */
export const SEVERAL_HINT = en(
  "Paying several people? Send to several queues them in one batch.",
);
