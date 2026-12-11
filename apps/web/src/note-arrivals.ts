import { useMemo } from "react";
import type { PoolEvent } from "@seal-pool/sdk/stark";
import type { TokenSymbol } from "./assets";
import type { Activity } from "./types";

/**
 * How funds of an asset came into the account: its own deposit, a payment someone sent it, or a
 * swap or private-quote trade that bought the asset (a fill's amounts are public, so a similar
 * withdrawal could be matched to it). The account's own private actions (a swap's leftover, a
 * split, a combine, a conversion, a payment's change) re-note what it already had: never one.
 */
export type ArrivalKind = "deposit" | "payment" | "buy";
export interface Arrival {
  /** The transaction that brought them in. */
  transaction: string;
  kind: ArrivalKind;
}

/** What the account's own records say brought funds in. Exact: nothing is guessed. */
export interface AccountInflows {
  /** Notes someone else's transaction put in the pool for it, by commitment. */
  notes: readonly {
    commitment: bigint;
    symbol: TokenSymbol;
    kind: "payment" | "buy";
  }[];
  /** Transactions its records name: its deposits, and payments it received. */
  transactions: readonly {
    hash: string;
    symbol: TokenSymbol;
    kind: ArrivalKind;
  }[];
  /** Its deposits' and its orders' recovery hints (the wallet's credit openings), lowercase. */
  credits: ReadonlySet<string>;
  /** The intent adapter: its deposit under one of `credits` is one of the account's orders filling. */
  intents?: string;
  /** Other adapters: their deposits move the account's own funds back, nothing new. */
  adapters?: ReadonlySet<string>;
}

type Position = { id: string; symbol: string; underlying?: string };

/** The note of a received row's id: an arrival at an address, or a payment link claimed. */
const RECEIVED_ID = /^(arrival|claim):(\d+)$/;

/**
 * What brought funds in, from what the account keeps: its activity (deposits, payments that
 * arrived, payment links claimed), the payments it holds unclaimed, the notes its private-quote
 * trades bought, and its credit openings (deposits, and its orders' fills).
 */
export function accountInflows({
  activity = [],
  spendable = [],
  legs = [],
  credits = [],
  positions,
  intents,
  adapters = [],
}: {
  activity?: readonly Pick<Activity, "id" | "kind" | "token" | "txHash">[];
  /** Notes it can spend: kind 2 is a payment received and not yet claimed. */
  spendable?: readonly {
    kind: number;
    note: { asset: bigint };
    proof: { leaf: bigint };
  }[];
  /** Its private-quote legs: what the counterparty's leg paid it. */
  legs?: readonly { receives: { position: string; commitment: bigint } }[];
  credits?: readonly { recoveryHash: string }[];
  positions: readonly Position[];
  intents?: string;
  /** Every adapter that deposits for it, the intent adapter among them. */
  adapters?: readonly (string | undefined)[];
}): AccountInflows {
  const symbolOf = (asset: bigint) =>
    positions.find((p) => BigInt(p.id) === asset)?.symbol as
      | TokenSymbol
      | undefined;
  const notes: AccountInflows["notes"][number][] = [];
  const transactions: AccountInflows["transactions"][number][] = [];
  for (const item of activity) {
    const received = RECEIVED_ID.exec(item.id);
    if (received)
      notes.push({
        commitment: BigInt(received[2]),
        symbol: item.token,
        kind: "payment",
      });
    // A move between its own addresses brings nothing in.
    else if (item.id.startsWith("move:")) continue;
    else if (
      item.txHash &&
      (item.kind === "deposit" || item.kind === "receive")
    )
      transactions.push({
        hash: item.txHash,
        symbol: item.token,
        kind: item.kind === "deposit" ? "deposit" : "payment",
      });
  }
  for (const n of spendable) {
    const symbol = n.kind === 2 ? symbolOf(n.note.asset) : undefined;
    if (symbol)
      notes.push({ commitment: n.proof.leaf, symbol, kind: "payment" });
  }
  for (const leg of legs) {
    const symbol = symbolOf(BigInt(leg.receives.position));
    if (symbol)
      notes.push({ commitment: leg.receives.commitment, symbol, kind: "buy" });
  }
  const lower = (value: string | undefined) => value?.toLowerCase();
  return {
    notes,
    transactions,
    credits: new Set(credits.map((c) => c.recoveryHash.toLowerCase())),
    intents: lower(intents),
    adapters: new Set(
      adapters
        .map(lower)
        .filter((a): a is string => Boolean(a) && a !== lower(intents)),
    ),
  };
}

/**
 * For each asset, the latest transaction that brought funds of it into this account, and how
 * (`ArrivalKind`). Read from pool logs already fetched, in chain order; nothing is requested. An
 * asset whose inflows are all older than the logs kept is left out.
 */
export function noteArrivals(
  logs: readonly PoolEvent[],
  inflows: AccountInflows,
  positions: readonly Position[],
): Partial<Record<TokenSymbol, Arrival>> {
  const byNote = new Map(inflows.notes.map((n) => [n.commitment, n] as const));
  const byTransaction = new Map<
    string,
    AccountInflows["transactions"][number][]
  >();
  for (const t of inflows.transactions) {
    const key = t.hash.toLowerCase();
    byTransaction.set(key, [...(byTransaction.get(key) ?? []), t]);
  }
  const positionOf = (asset: string) =>
    positions.find(
      (p) =>
        p.id.toLowerCase() === asset.toLowerCase() ||
        p.underlying?.toLowerCase() === asset.toLowerCase(),
    );
  const found: Partial<Record<TokenSymbol, Arrival>> = {};
  const add = (symbol: TokenSymbol, transaction: string, kind: ArrivalKind) => {
    found[symbol] = { transaction, kind };
  };
  // A pool payout to an adapter precedes the corresponding credit in the same transaction.
  let payout: { tx: string; recipient: string } | undefined;
  const seen = new Set<string>();
  for (const log of logs) {
    const hash = log.tx;
    if (!seen.has(hash)) {
      seen.add(hash);
      for (const t of byTransaction.get(hash) ?? [])
        add(t.symbol, hash, t.kind);
    }
    if (log.event === "Payout") {
      payout = { tx: hash, recipient: log.recipient };
      continue;
    }
    if (
      log.event !== "Deposit" &&
      log.event !== "Transact" &&
      log.event !== "Consolidate"
    )
      continue;
    if (log.event === "Deposit" && inflows.credits.has(log.hint)) {
      const by = payout?.tx === hash ? payout.recipient : undefined;
      const symbol = positionOf(log.positionId)?.symbol as
        | TokenSymbol
        | undefined;
      if (symbol && !(by && inflows.adapters?.has(by)))
        add(symbol, hash, by && by === inflows.intents ? "buy" : "deposit");
    }
    for (const cm of [log.cm].flat()) {
      const note = byNote.get(BigInt(cm));
      if (note) add(note.symbol, hash, note.kind);
    }
    payout = undefined;
  }
  return found;
}

/** `noteArrivals` over the pool logs the account's sync read, from the account's own records. */
export function useNoteArrivals(
  wallet:
    | {
        view?: { logs: readonly PoolEvent[] };
        spendable: Parameters<typeof accountInflows>[0]["spendable"];
        state: {
          credits: readonly { recoveryHash: string }[];
          rfqLegs?: Parameters<typeof accountInflows>[0]["legs"];
        };
      }
    | undefined,
  activity: readonly Activity[] | undefined,
  positions: readonly Position[],
  adapters: { intents?: string } | undefined,
) {
  const logs = wallet?.view?.logs;
  const spendable = wallet?.spendable;
  const credits = wallet?.state.credits.length;
  const legs = wallet?.state.rfqLegs?.length;
  const records = activity?.length;
  return useMemo(
    () =>
      noteArrivals(
        logs ?? [],
        accountInflows({
          activity,
          spendable,
          legs: wallet?.state.rfqLegs,
          credits: wallet?.state.credits,
          positions,
          intents: adapters?.intents,
          adapters: [adapters?.intents],
        }),
        positions,
      ),
    // The wallet and the vault's activity change in place: their lengths say when.
    [logs, spendable, credits, legs, activity, records, positions, adapters],
  );
}
