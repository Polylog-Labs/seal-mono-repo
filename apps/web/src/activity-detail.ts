import { en } from "../../shared/i18n/core";
import {
  intentSwap,
  recordSwap,
  SWAP_ROUTES,
  SWAP_TITLES,
  tradeSwap,
  type Swap,
} from "./activity-swaps";
import type { PoolEvent } from "./shield-guidance";
import type { AmountRounding } from "./token-amount";
import type { Activity } from "./types";

/**
 * What one of this account's own actions was, for the Activity page's detail.
 *
 * Public fills show the swap, but only the account can identify its owner.
 * The vault keeps its activity, orders, RFQ legs,
 * in-flight records, payments and transfer records. A row is this account's
 * only on an exact match (a transaction hash, a commitment, a nullifier or a
 * hint it holds), never by guessing from time or amount; everyone else's
 * private action stays unknown.
 */

const lower = (value: string) => value.toLowerCase();

/**
 * An action's amount as its row and its detail show it. A payment that arrived by itself keeps its
 * text in `amount` (seal-owners.ts); everything else keeps units there and its text in `detail`.
 */
export const activityAmount = (
  item: Pick<Activity, "id" | "amount" | "detail">,
) => item.detail ?? (item.id.startsWith("arrival:") ? item.amount : "");

/** What one pool event's own logs publish, to match it to this account's records. */
export interface PoolEventKeys {
  /** Its transaction, lowercase. */
  tx: string;
  block?: number;
  proof?: "Transact" | "Consolidate";
  /** The payment output of Transact, also used to recognize an RFQ leg. */
  payment?: string;
  /** The transaction carries several proved actions (a relayer's batch): its hash alone doesn't say whose this one is. */
  batched: boolean;
  /** Leaves it inserted, its checkpoint and credited notes included, in decimal. */
  commitments: string[];
  /** Checkpoint nullifiers it spent, in decimal. */
  nullifiers: string[];
  /** Hints (recovery hashes) of its checkpoint, credits and conversion, lowercase. */
  hints: string[];
  deposits: {
    commitment?: string;
    depositor?: string;
    asset: string;
    assets: bigint;
    hint: string;
  }[];
  withdrawals: {
    recipient: string;
    asset: string;
    assets: bigint;
    fee: bigint;
    /** The recipient refused the ETH: the pool held it to be claimed. */
    deferred?: true;
  }[];
  conversion?: { source: string; destination: string };
}

export type OwnIntentStatus =
  | "prepared"
  | "open"
  | "filled"
  | "cancelled"
  | "expired"
  | "withdrawn";
/** A Dutch-auction order this account made: a limit order, or a market swap's auction. */
export interface OwnIntent {
  id: string;
  status: OwnIntentStatus;
  /** The exact inputs of a hash-based order, in hex. */
  nullifiers?: readonly string[];
  terms: {
    sellPosition: string;
    sellShares: bigint;
    buyPosition: string;
    /** Buy-token units a fill credits at or before the auction's start. */
    startAmount: bigint;
    /** The floor: a limit order has equal start and end amounts. */
    endAmount: bigint;
    auctionStart: bigint;
    expiresAt: bigint;
    recoveryHash?: string;
  };
  /** Once filled: what it sold and bought, from the adapter's `IntentFilled` (`wallet.intents()`). */
  fill?: {
    transactionHash: string;
    block?: number;
    /** Sell tokens the fill paid the solver. */
    sellAmount?: bigint;
    /** Buy tokens credited to this account's new note. */
    credit: bigint;
  };
}
/** One leg of a private-quote (RFQ) trade this account proved. */
export interface OwnLeg {
  /** The adapter's trade hash, which the trade's record names (`Activity.trade`). */
  tradeHash?: string;
  role: "taker" | "maker";
  /** The note this leg pays the counterparty: inserted by this account's own leg. */
  pays: bigint;
  /** The note the counterparty's leg pays this account. */
  receives: { position: string; shares: bigint; commitment: bigint };
  /** What the leg sold: absent from legs proved before it was recorded. */
  sold?: { position: string; shares: bigint };
}

/** A proved action's durable record, kept a while after it lands. */
export interface OwnInFlight {
  operation: import("@seal-pool/sdk/stark").InFlightOperation | "settle";
  state: import("@seal-pool/sdk/stark").InFlightState;
  createdAt: number;
  nullifiers: readonly bigint[];
  commitments: readonly bigint[];
  transactionHash?: string;
}
export type OwnPaymentState =
  | "prepared"
  | "pending"
  | "reclaimable"
  | "consumed"
  | "reclaimed"
  | "spent_without_event";
/** A payment this account sent: its note, inserted by the send. */
export interface OwnPayment {
  commitment: bigint;
  kind: "reclaimable" | "direct" | "link";
  /** "25 USDC". */
  amount?: string;
  /** Who it went to, when known. */
  to?: string;
  /** Where a reclaimable payment or a link's payment stands. */
  state?: OwnPaymentState;
  /** A payment link's expiry, and when it was taken back. */
  expiresAt?: number;
  settledAt?: number;
}
/** A reclaimable transfer's record, sent (refund) or received (recipient). */
export interface OwnTransfer {
  commitment: string;
  transferTxHash: string;
  role: "recipient" | "refund";
  settlement?: { kind: "claimed" | "reclaimed"; txHash: string };
}
export interface OwnRecords {
  activity: readonly Activity[];
  intents: readonly OwnIntent[];
  legs: readonly OwnLeg[];
  inFlight: readonly OwnInFlight[];
  payments: readonly OwnPayment[];
  transfers: readonly OwnTransfer[];
  /** The account's checkpoints: each proved action of its own creates one. */
  checkpoints: readonly { commitment: bigint; nullifier: bigint }[];
  /** Hints of its deposits and credits. */
  credits: readonly string[];
}

/**
 * The id of the history row of a received payment collected on its own, by its note:
 * `collect:<commitment>@<leaf>`. Two payments can share a commitment and each is collected once,
 * so the row is keyed per note, as the note's nullifier is (one per commitment and leaf). The
 * commitment stays first, where `idNote` reads it; a row saved before this names it alone.
 */
export const collectRowId = (note: {
  proof: { leaf: bigint };
  index: number;
}) => `collect:${note.proof.leaf}@${note.index}`;

const ID_COMMITMENT = /^(move|claim|collect|arrival|link):(\d+)(?:@\d+)?$/;
/** The note a row's id names: `move:`, `claim:`, `collect:` (a received payment collected on its
 * own) or `arrival:` (received) or `link:` (a sent link's payment), and its commitment. */
const idNote = (id: string) => {
  const match = ID_COMMITMENT.exec(id);
  return match
    ? {
        kind: match[1] as "move" | "claim" | "collect" | "arrival" | "link",
        commitment: match[2],
      }
    : undefined;
};

/** Everything that ties a pool event to this account, in one place. */
export interface OwnIndex {
  /** Transactions it sent. */
  txs: Set<string>;
  /** Commitments its own actions inserted. */
  made: Set<string>;
  /** Notes someone else's action paid it. */
  received: Set<string>;
  nullifiers: Set<string>;
  hints: Set<string>;
}

export function ownIndex(records: OwnRecords): OwnIndex {
  const index: OwnIndex = {
    txs: new Set(),
    made: new Set(),
    received: new Set(),
    nullifiers: new Set(),
    hints: new Set(),
  };
  const tx = (hash: string | undefined) => {
    if (hash) index.txs.add(lower(hash));
  };
  for (const item of records.activity) {
    tx(item.txHash);
    const note = idNote(item.id);
    // A move or a claim is this account's own action; an arrival was someone's payment to it, as
    // is the payment a collection claimed.
    if (note)
      (note.kind === "arrival" || note.kind === "collect"
        ? index.received
        : index.made
      ).add(note.commitment);
  }
  for (const c of records.checkpoints) {
    index.made.add(c.commitment.toString());
    index.nullifiers.add(c.nullifier.toString());
  }
  for (const f of records.inFlight) {
    if (f.state === "mined") tx(f.transactionHash);
    for (const c of f.commitments) index.made.add(c.toString());
    for (const n of f.nullifiers) index.nullifiers.add(n.toString());
  }
  // Only the note this account's leg pays: the counterparty's leg is theirs.
  for (const leg of records.legs) index.made.add(leg.pays.toString());
  for (const p of records.payments) index.made.add(p.commitment.toString());
  for (const t of records.transfers) {
    const commitment = BigInt(t.commitment).toString();
    if (t.role === "refund") {
      tx(t.transferTxHash);
      index.made.add(commitment);
      if (t.settlement?.kind === "reclaimed") tx(t.settlement.txHash);
    } else {
      index.received.add(commitment);
      if (t.settlement?.kind === "claimed") tx(t.settlement.txHash);
    }
  }
  for (const i of records.intents) {
    if (i.terms.recoveryHash) index.hints.add(lower(i.terms.recoveryHash));
    if (i.fill)
      for (const n of i.nullifiers ?? [])
        index.nullifiers.add(BigInt(n).toString());
  }
  for (const hint of records.credits) index.hints.add(lower(hint));
  return index;
}

/**
 * Whether a pool event is this account's: one of its own actions ("made"), or someone's
 * payment to it ("received"). Undefined for everyone else's, which stays unknown.
 */
export function ownership(
  event: Pick<PoolEvent, "mine">,
  keys: PoolEventKeys | undefined,
  index: OwnIndex,
): "made" | "received" | undefined {
  if (event.mine) return "made";
  if (!keys) return undefined;
  if (
    (!keys.batched && index.txs.has(keys.tx)) ||
    keys.nullifiers.some((n) => index.nullifiers.has(n)) ||
    keys.commitments.some((c) => index.made.has(c)) ||
    keys.hints.some((h) => index.hints.has(h))
  )
    return "made";
  if (keys.commitments.some((c) => index.received.has(c))) return "received";
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// The detail.

export type DetailTone = "done" | "pending" | "ended";
export interface DetailRow {
  label: string;
  value: string;
  /** An amount, shown rounded this way (`capAmountText`): hidden while balances are. */
  amount?: AmountRounding;
  /** The token it is in, for its logo. */
  token?: string;
  /**
   * Where the detail shows it. "lead": the headline at its top (a swap's two sides, a send's
   * amount and recipient). "meta": the small line beside its status and time (a swap's route).
   * Else one of the facts below the headline.
   */
  place?: "lead" | "meta";
}
export interface ActivityDetail {
  /** What the operation was: "Limit order", "Reclaimable send"… */
  title: string;
  summary?: string;
  status: { label: string; tone: DetailTone };
  time?: number;
  rows: DetailRow[];
  transactions: { label: string; hash: string }[];
}
export interface DetailFormat {
  /** Shares of a position (by id or token address) as its asset: "25 USDC". */
  shares(
    position: string,
    shares: bigint,
    rounding: AmountRounding,
  ): string | undefined;
  /** Token units of a position's asset: "25 USDC". */
  assets(
    position: string,
    assets: bigint,
    rounding: AmountRounding,
  ): string | undefined;
  /** A position's token (by id or token address): its symbol, for a logo, and its decimals. */
  token?(position: string): { symbol: string; decimals: number } | undefined;
  /** Shares of a position as units of its token, at this account's rate. */
  shareUnits?(position: string, shares: bigint): bigint | undefined;
  /** When a block was made (ms), when the account's sync read it. */
  blockTime?(block: number): number | undefined;
  /** A position's name: "USDC · Aave". */
  position(position: string): string | undefined;
  mode(position: string): "idle" | "aave" | undefined;
  /** "Nov 26, 3:12 PM". */
  date(ms: number): string;
  /** A name for an address paid or withdrawn to, when the account knows it. */
  name?(address: string): string | undefined;
  /** This account's receive address by index. */
  address?(index: number): string;
  /** The pool's adapters, lowercase: their deposits and withdrawals are private actions. */
  intents?: string;
  /** `SealEth`, lowercase: an ETH exit names it, not the wallet the ETH went to. */
  eth?: string;
  now: number;
}
export type DetailSource =
  | { activity: Activity }
  | { intent: OwnIntent }
  | {
      event: Pick<PoolEvent, "id" | "kind" | "time" | "mine">;
      keys?: PoolEventKeys;
    };
export interface DetailContext {
  records: OwnRecords;
  index: OwnIndex;
  /** Keys of the pool events read, by event id. */
  keys: ReadonlyMap<string, PoolEventKeys>;
  format: DetailFormat;
  /** The account has read where its orders stand since it opened. */
  ordersRead?: boolean;
}

const short = (address: string) =>
  `${address.slice(0, 6)}…${address.slice(-4)}`;
const DONE = { label: en("Complete"), tone: "done" } as const;

const FLIGHT_STATUS: Partial<
  Record<OwnInFlight["state"], { label: string; tone: DetailTone }>
> = {
  proved: { label: en("Sending"), tone: "pending" },
  submitted: { label: en("Sending"), tone: "pending" },
  broadcast: { label: en("Confirming"), tone: "pending" },
  expired: { label: en("Didn’t go through"), tone: "ended" },
  replaced: { label: en("Replaced by another action"), tone: "ended" },
};

/** Every record that names the same operation as `source`, by exact match only. */
function gather(source: DetailSource, context: DetailContext) {
  const { records, index } = context;
  const event = "event" in source ? source.event : undefined;
  let activity = "activity" in source ? source.activity : undefined;
  let intent = "intent" in source ? source.intent : undefined;
  let keys = "event" in source ? source.keys : undefined;
  const all = [...context.keys.values()];
  // A market swap's record names the order it placed: its status and fill are that order's.
  const ordered = (item: Activity, order: OwnIntent) =>
    Boolean(item.intent && lower(item.intent) === lower(order.id));
  if (!intent && activity?.intent)
    intent = records.intents.find((item) => ordered(activity!, item));
  // An account row: the pool event of its transaction, or of its order's fill.
  if (!keys && activity?.txHash) {
    const tx = lower(activity.txHash);
    const candidates = all.filter((k) => k.tx === tx);
    keys =
      candidates.find((k) => !k.batched) ??
      candidates.find((k) => ownership({}, k, index) === "made");
  }
  if (!keys && intent?.terms.recoveryHash) {
    const hint = lower(intent.terms.recoveryHash);
    keys = all.find((k) => k.hints.includes(hint));
  }
  const tx = activity?.txHash ? lower(activity.txHash) : keys?.tx;
  const has = (commitment: bigint | string) =>
    Boolean(keys?.commitments.includes(BigInt(commitment).toString()));
  const note = activity && idNote(activity.id);
  if (!activity && tx)
    activity = records.activity.find(
      (item) => item.txHash && lower(item.txHash) === tx,
    );
  if (!activity && keys)
    activity = records.activity.find((item) => {
      const named = idNote(item.id);
      return named && has(named.commitment);
    });
  if (!intent && keys)
    intent = records.intents.find(
      (item) =>
        (item.fill &&
          lower(item.fill.transactionHash) === keys!.tx &&
          item.nullifiers?.some((n) =>
            keys!.nullifiers.includes(BigInt(n).toString()),
          )) ||
        (item.terms.recoveryHash &&
          keys!.hints.includes(lower(item.terms.recoveryHash))),
    );
  /** The swap's own record, when the order is a market swap that saved one. */
  const record = intent
    ? activity && ordered(activity, intent)
      ? activity
      : records.activity.find((item) => ordered(item, intent!))
    : undefined;
  const flight =
    (keys &&
      records.inFlight.find(
        (f) =>
          f.nullifiers.some((n) => keys!.nullifiers.includes(n.toString())) ||
          f.commitments.some(has),
      )) ??
    records.inFlight.find(
      (f) =>
        (tx && f.transactionHash && lower(f.transactionHash) === tx) ||
        (note && f.commitments.some((c) => c.toString() === note.commitment)),
    );
  // A trade's record names its leg (`trade`); else the leg whose note the event inserted.
  const named = activity?.trade && lower(activity.trade);
  const leg =
    (named &&
      records.legs.find((l) => l.tradeHash && lower(l.tradeHash) === named)) ||
    (keys && records.legs.find((l) => has(l.pays)));
  const payment = records.payments.find(
    (p) =>
      has(p.commitment) ||
      flight?.commitments.includes(p.commitment) ||
      (note?.kind === "link" && p.commitment.toString() === note.commitment),
  );
  const transfer = records.transfers.find(
    (t) =>
      (tx &&
        (lower(t.transferTxHash) === tx ||
          (t.settlement && lower(t.settlement.txHash) === tx))) ||
      has(t.commitment),
  );
  return {
    event,
    activity,
    intent,
    record,
    keys,
    tx,
    flight,
    leg,
    payment,
    transfer,
    received:
      event && keys ? ownership(event, keys, index) === "received" : false,
  };
}
type Facts = ReturnType<typeof gather>;

/** The swap the facts name, from the shared reading of swaps (`activity-swaps.ts`). */
function swapOf(facts: Facts, context: DetailContext): Swap | undefined {
  const { activity, intent, leg, keys } = facts;
  const swaps = {
    format: context.format,
    keys,
    ordersRead: context.ordersRead,
  };
  if (intent) return intentSwap(intent, swaps, facts.record);
  const record = activity?.kind === "swap" ? activity : undefined;
  if (leg || record?.swapRoute === "rfq") return tradeSwap(swaps, record, leg);
  return record && recordSwap(record, swaps);
}

/**
 * What one of this account's swaps sold and bought and where it stands, for its Activity row: the
 * same reading its detail shows. Undefined for anything but a swap.
 */
export function activitySwap(
  source: { activity: Activity } | { intent: OwnIntent },
  context: DetailContext,
): Swap | undefined {
  return swapOf(gather(source, context), context);
}

/**
 * What an account row or one of this account's pool events was, from its own records. A pool
 * event that isn't this account's has none: undefined.
 */
export function activityDetail(
  source: DetailSource,
  context: DetailContext,
): ActivityDetail | undefined {
  if ("event" in source && !ownership(source.event, source.keys, context.index))
    return undefined;
  const facts = gather(source, context);
  // An order's own rows say when it was placed; "When" is its fill's block, from the pool.
  const time =
    facts.event?.time ??
    facts.activity?.timestamp ??
    (facts.intent ? undefined : facts.flight?.createdAt);
  const detail = describe(facts, context);
  const seen = new Set<string>();
  return {
    ...detail,
    time: detail.time ?? time,
    rows: detail.rows.filter((row) => row.value),
    transactions: detail.transactions.filter(({ hash }) => {
      const key = lower(hash);
      if (!/^0x[\da-f]{64}$/.test(key) || seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
  };
}

type Draft = Omit<ActivityDetail, "time"> & { time?: number };

function describe(facts: Facts, context: DetailContext): Draft {
  const { activity, flight, transfer, keys, event, tx } = facts;
  const settledHere =
    transfer?.settlement && tx && lower(transfer.settlement.txHash) === tx;
  const swap = swapOf(facts, context);
  if (swap) return swapDetail(swap, facts, context);
  if (
    settledHere &&
    transfer!.role === "refund" &&
    transfer!.settlement!.kind === "reclaimed"
  )
    return reclaimDetail(facts);
  if (settledHere && transfer!.role === "recipient")
    return {
      title: en("Payment claimed"),
      summary: en("You claimed a payment sent to you. It’s in your balance."),
      status: DONE,
      rows: [],
      transactions: [
        { label: en("Claim", "noun"), hash: transfer!.settlement!.txHash },
      ],
    };
  if (activity?.kind === "reclaim" || flight?.operation === "reclaim")
    return reclaimDetail(facts);
  if (activity?.id.startsWith("collect:"))
    return {
      title: en("Payment collected"),
      summary: en(
        "SEAL collected a reclaimable payment sent to you into your balance on its own, after a random wait. Its sender sees only this claim.",
      ),
      status: DONE,
      rows: [],
      transactions: activity.txHash
        ? [{ label: en("Claim", "noun"), hash: activity.txHash }]
        : [],
    };
  if (
    activity?.kind === "send" ||
    facts.payment ||
    flight?.operation === "transfer" ||
    flight?.operation === "direct" ||
    (transfer?.role === "refund" && !settledHere)
  )
    return sendDetail(facts, context);
  if (
    activity?.kind === "receive" ||
    transfer?.role === "recipient" ||
    facts.received
  )
    return receiveDetail(facts, context);
  if (
    activity?.kind === "withdraw" ||
    flight?.operation === "withdraw" ||
    event?.kind === "withdraw"
  )
    return withdrawDetail(facts, context);
  if (activity?.kind === "deposit" || event?.kind === "deposit")
    return depositDetail(facts, context);
  if (
    activity?.kind === "combine" ||
    flight?.operation === "convert" ||
    keys?.conversion
  )
    return conversionDetail(facts, context);
  if (flight?.operation === "settle")
    return {
      title: en("Note split"),
      summary: en(
        "A private change to your own notes, such as splitting one for an order. Nothing left your account.",
      ),
      status: flightStatus(facts),
      rows: [],
      transactions: txList(facts, en("Transaction")),
    };
  return {
    title: en("Private action"),
    summary: en(
      "One of your own actions. This device keeps no other record of it.",
    ),
    status: DONE,
    rows: [],
    transactions: txList(facts, en("Transaction")),
  };
}

const flightStatus = (facts: Facts) =>
  (facts.flight && FLIGHT_STATUS[facts.flight.state]) ?? DONE;
function txList(facts: Facts, label: string) {
  const hash =
    facts.activity?.txHash || facts.keys?.tx || facts.flight?.transactionHash;
  return hash ? [{ label, hash }] : [];
}

/**
 * A swap: both sides with their logos, the rate it got, how it traded and its fill. While nothing
 * was bought (an open, expired or cancelled order) it is what the order offered: what it sells,
 * its floor and its expiry. A side no record holds reads "—", never a guess.
 */
function swapDetail(
  swap: Swap,
  facts: Facts,
  { format }: DetailContext,
): Draft {
  const order = swap.route !== "rfq";
  const side = (
    label: string,
    value: { text?: string; symbol?: string },
    fallback = "—",
  ): DetailRow =>
    value.text === undefined
      ? { label, value: fallback, token: value.symbol, place: "lead" }
      : {
          label,
          value: value.text,
          amount: "nearest",
          token: value.symbol,
          place: "lead",
        };
  // Nothing bought: what the order offers, and its floor.
  const unfilled = swap.bought.state === "minimum";
  const rows: DetailRow[] = unfilled
    ? [
        side(en("Sell", "noun"), swap.sold),
        {
          label: en("Receive at least"),
          value: swap.minimum ?? "",
          amount: "down",
          token: swap.bought.symbol,
          place: "lead",
        },
      ]
    : [
        side(
          swap.status.tone === "done" ? en("Sold") : en("Sell", "noun"),
          swap.sold,
        ),
        side(
          en("Received"),
          swap.bought,
          swap.bought.state === "awaiting" ? en("Awaiting fill") : "—",
        ),
        ...(swap.rate
          ? [{ label: en("Effective rate"), value: swap.rate }]
          : []),
      ];
  rows.push({
    label: en("Route"),
    value: SWAP_ROUTES[swap.route],
    place: "meta",
  });
  if (unfilled && swap.expiresAt !== undefined)
    rows.push({
      label: swap.expiresAt > format.now ? en("Expires") : en("Expiry"),
      value: format.date(swap.expiresAt),
    });
  const transaction =
    swap.transaction ??
    (swap.route === "rfq" ? txList(facts, en("Trade"))[0]?.hash : undefined);
  return {
    title: SWAP_TITLES[swap.route],
    summary: swap.status.summary,
    status: { label: swap.status.label, tone: swap.status.tone },
    // When it filled, from its block; else when it was placed or saved.
    time: swap.filledAt ?? facts.event?.time ?? swap.placedAt,
    rows,
    transactions: transaction
      ? [
          {
            label: order
              ? facts.intent
                ? en("Fill")
                : en("Swap")
              : en("Trade"),
            hash: transaction,
          },
        ]
      : [],
  };
}

const SENT_STATUS: Record<
  OwnPaymentState,
  { label: string; tone: DetailTone }
> = {
  prepared: { label: en("Sending"), tone: "pending" },
  pending: { label: en("Not claimed yet"), tone: "pending" },
  reclaimable: { label: en("Ready to reclaim"), tone: "pending" },
  consumed: { label: en("Claimed"), tone: "done" },
  spent_without_event: { label: en("Claimed"), tone: "done" },
  reclaimed: { label: en("Reclaimed"), tone: "ended" },
};

function sendDetail(facts: Facts, { format }: DetailContext): Draft {
  const { activity, payment, flight, transfer } = facts;
  // The app saves a recipient for every send but a link's.
  const kind =
    payment?.kind ??
    (flight?.operation === "direct"
      ? "direct"
      : activity && !activity.recipient
        ? "link"
        : flight?.operation === "transfer" || transfer?.role === "refund"
          ? "reclaimable"
          : undefined);
  const amount: DetailRow = {
    label: en("Sent"),
    value: activity?.detail ?? payment?.amount ?? "",
    amount: "nearest",
    token: activity?.token,
    place: "lead",
  };
  const to: DetailRow = {
    label: en("To"),
    place: "lead",
    value:
      (activity?.recipient && format.name?.(activity.recipient)) ??
      payment?.to ??
      (activity?.recipient ? en("A SEAL address") : ""),
  };
  const sent = txList(facts, en("Sent"));
  if (!sent.length && transfer?.role === "refund")
    sent.push({ label: en("Sent"), hash: transfer.transferTxHash });
  const settlement =
    transfer?.settlement && transfer.role === "refund"
      ? [
          {
            label:
              transfer.settlement.kind === "claimed"
                ? en("Claimed")
                : en("Reclaimed"),
            hash: transfer.settlement.txHash,
          },
        ]
      : [];
  const live = flight && FLIGHT_STATUS[flight.state];
  if (kind === "link") {
    const state = payment?.state;
    // The same reading as the link's row on Transfers (`sentLinkState`). Without its payment (an
    // entry saved before link sends kept their transaction, or its pool event not read yet) where
    // the link stands is unknown: say only that it was sent.
    const status: { label: string; tone: DetailTone } =
      live ??
      (!payment
        ? { label: en("Sent"), tone: "done" }
        : payment.settledAt || state === "reclaimed"
          ? { label: en("Taken back"), tone: "ended" }
          : state === "consumed" || state === "spent_without_event"
            ? { label: en("Claimed"), tone: "done" }
            : state === "reclaimable"
              ? { label: en("Ready to take back"), tone: "pending" }
              : !state || state === "prepared"
                ? { label: en("Sending"), tone: "pending" }
                : payment.expiresAt !== undefined &&
                    payment.expiresAt <= format.now
                  ? { label: en("Expired"), tone: "ended" }
                  : { label: en("Not claimed yet"), tone: "pending" });
    return {
      title: en("Payment link"),
      summary: en(
        "Anyone with the link can claim it. Unclaimed, it comes back to you.",
      ),
      status,
      rows: [
        amount,
        ...(payment?.expiresAt !== undefined
          ? [
              {
                label:
                  payment.expiresAt > format.now
                    ? en("Expires")
                    : en("Expired"),
                value: format.date(payment.expiresAt),
              },
            ]
          : []),
      ],
      transactions: [...sent, ...settlement],
    };
  }
  if (kind === "direct")
    return {
      title: en("Direct send"),
      summary: en(
        "Final: it went straight to their balance, with nothing to claim.",
      ),
      status: live ?? DONE,
      rows: [amount, to],
      transactions: sent,
    };
  if (kind === "reclaimable") {
    const status =
      live ??
      (transfer?.settlement
        ? transfer.settlement.kind === "claimed"
          ? SENT_STATUS.consumed
          : SENT_STATUS.reclaimed
        : payment?.state
          ? SENT_STATUS[payment.state]
          : { label: en("Sent"), tone: "done" as const });
    return {
      title: en("Reclaimable send"),
      summary: en(
        "If unclaimed, you can take it back 7 days after the pool first includes it in a committed root.",
      ),
      status,
      rows: [amount, to],
      transactions: [...sent, ...settlement],
    };
  }
  return {
    title: en("Private transfer"),
    status: live ?? DONE,
    rows: [amount, to],
    transactions: sent,
  };
}

function reclaimDetail(facts: Facts): Draft {
  const { activity, transfer } = facts;
  return {
    title: en("Payment reclaimed"),
    summary: en("An unclaimed payment came back to your balance."),
    status: flightStatus(facts),
    rows: [
      {
        label: en("Reclaimed"),
        value: activity?.detail ?? "",
        amount: "nearest",
        token: activity?.token,
        place: "lead",
      },
    ],
    transactions: [
      ...(transfer?.settlement?.kind === "reclaimed"
        ? [{ label: en("Reclaim", "noun"), hash: transfer.settlement.txHash }]
        : txList(facts, en("Reclaim", "noun"))),
      ...(transfer
        ? [{ label: en("Sent"), hash: transfer.transferTxHash }]
        : []),
    ],
  };
}

function receiveDetail(facts: Facts, { format }: DetailContext): Draft {
  const { activity, transfer } = facts;
  const note = activity && idNote(activity.id);
  const amount = (label: string): DetailRow => ({
    label,
    value: activity ? activityAmount(activity) : "",
    amount: "nearest",
    token: activity?.token,
    place: "lead",
  });
  const at = (label: string) =>
    activity?.address !== undefined && format.address
      ? [{ label, value: format.address(activity.address) }]
      : [];
  if (note?.kind === "move")
    return {
      title: en("Moved to main balance"),
      summary: en(
        "A payment to another of your addresses, moved where you can spend it.",
      ),
      status: DONE,
      rows: [amount(en("Moved")), ...at(en("From"))],
      transactions: txList(facts, en("Move")),
    };
  if (note?.kind === "claim")
    return {
      title: en("Payment link claimed"),
      summary: en("You claimed a payment link. It’s in your main balance."),
      status: DONE,
      rows: [amount(en("Claimed"))],
      transactions: txList(facts, en("Claim", "noun")),
    };
  const status: { label: string; tone: DetailTone } =
    transfer?.role === "recipient"
      ? transfer.settlement?.kind === "claimed"
        ? { label: en("Claimed"), tone: "done" }
        : transfer.settlement?.kind === "reclaimed"
          ? { label: en("Taken back by the sender"), tone: "ended" }
          : { label: en("Not claimed yet"), tone: "pending" }
      : DONE;
  return {
    title: en("Payment received"),
    summary: en(
      "Someone paid you privately. Only you and the sender can see how much you received.",
    ),
    status,
    rows: [amount(en("Received")), ...at(en("At"))],
    transactions: [
      ...(transfer?.role === "recipient"
        ? [{ label: en("Payment"), hash: transfer.transferTxHash }]
        : txList(facts, en("Payment"))),
      ...(transfer?.settlement?.kind === "claimed"
        ? [{ label: en("Claim", "noun"), hash: transfer.settlement.txHash }]
        : []),
    ],
  };
}

function withdrawDetail(facts: Facts, { format }: DetailContext): Draft {
  const { activity, keys } = facts;
  const adapters = new Set([format.intents].filter(Boolean));
  const exit = keys?.withdrawals.find((w) => !adapters.has(w.recipient));
  return {
    title: en("Withdrawal"),
    summary: en("Public: the amount and the receiving address are on chain."),
    status: exit?.deferred
      ? { label: en("Refused by the recipient"), tone: "ended" }
      : flightStatus(facts),
    rows: [
      {
        label: en("Withdrawn"),
        value:
          activity?.detail ??
          (exit
            ? (format.assets(exit.asset, exit.assets, "nearest") ?? "")
            : ""),
        amount: "nearest",
        token: activity?.token ?? (exit && format.token?.(exit.asset)?.symbol),
        place: "lead",
      },
      ...(exit && exit.recipient !== format.eth
        ? [
            {
              label: en("To"),
              value: format.name?.(exit.recipient) ?? short(exit.recipient),
              place: "lead" as const,
            },
          ]
        : []),
      ...(exit && exit.fee > 0n
        ? [
            {
              label: en("Fee"),
              value: format.assets(exit.asset, exit.fee, "up") ?? "",
              amount: "up" as const,
            },
          ]
        : []),
    ],
    transactions: txList(facts, en("Withdrawal")),
  };
}

function depositDetail(facts: Facts, { format }: DetailContext): Draft {
  const { activity, keys } = facts;
  const adapters = new Set([format.intents].filter(Boolean));
  const deposit = keys?.deposits.find(
    (d) => !d.depositor || !adapters.has(d.depositor),
  );
  return {
    title: en("Deposit", "noun"),
    summary: en(
      "Public: the amount is on chain. What you do with it next is private.",
    ),
    status: DONE,
    rows: [
      {
        label: en("Deposited"),
        value:
          activity?.detail ??
          (deposit
            ? (format.assets(deposit.asset, deposit.assets, "nearest") ?? "")
            : ""),
        amount: "nearest",
        token:
          activity?.token ?? (deposit && format.token?.(deposit.asset)?.symbol),
        place: "lead",
      },
    ],
    transactions: txList(facts, en("Deposit", "noun")),
  };
}

function conversionDetail(facts: Facts, { format }: DetailContext): Draft {
  const { activity, keys } = facts;
  const conversion = keys?.conversion;
  const mode = conversion && format.mode(conversion.destination);
  return {
    title:
      mode === "aave"
        ? en("Earn with Aave")
        : mode === "idle"
          ? en("Stop earning")
          : en("Conversion"),
    summary:
      mode === "aave"
        ? en("Moved into Aave, where it earns variable yield.")
        : mode === "idle"
          ? en("Moved out of Aave into your idle balance.")
          : en("Moved between your idle and Aave balances."),
    status: flightStatus(facts),
    rows: [
      {
        label: en("Moved"),
        value: activity?.detail ?? "",
        amount: "nearest",
        token: activity?.token,
        place: "lead",
      },
      ...(conversion
        ? [
            {
              label: en("From"),
              value: format.position(conversion.source) ?? "",
            },
            {
              label: en("To"),
              value: format.position(conversion.destination) ?? "",
            },
          ]
        : []),
    ],
    transactions: txList(facts, en("Conversion")),
  };
}
