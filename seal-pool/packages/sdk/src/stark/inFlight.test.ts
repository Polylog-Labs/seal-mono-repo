import { describe, expect, it } from "vitest";
import {
  compactInFlight,
  holdsNotes,
  inFlightHoldsUntil,
  mergeInFlight,
  reconcileInFlightRecords,
  reservedByInFlight,
  sentTransactionHash,
  type InFlightRecord,
} from "./inFlight.js";

const tx = "0x" + "ab".repeat(32);
function payment(changes: Partial<InFlightRecord> = {}): InFlightRecord {
  return {
    id: "payment",
    operation: "transfer",
    state: "proved",
    via: "wallet",
    createdAt: 100_999,
    updatedAt: 100_999,
    deadline: 900n,
    commitments: ["recipient", "change"],
    nullifiers: ["first", "second"],
    notes: ["one", "two"],
    ...changes,
  };
}

describe("wallet reservations after a restart", () => {
  it("releases an unanswered prompt after ten minutes or at the proof deadline, whichever is earlier", () => {
    const record = payment();
    expect(holdsNotes(record, 700n)).toBe(true);
    expect(reservedByInFlight([record], 701n)).toEqual(new Set());
    expect(inFlightHoldsUntil(payment({ deadline: 500n }))).toBe(500n);
    for (const pending of [
      payment({ state: "broadcast" }),
      payment({ via: "relayer" }),
      payment({ transactionHash: tx }),
      payment({ createdAt: NaN }),
    ]) {
      expect(holdsNotes(pending, 900n)).toBe(true);
      expect(holdsNotes(pending, 901n)).toBe(false);
    }
  });

  it("retains the transaction hash if the wallet sent before losing the reply", () => {
    expect(sentTransactionHash({ info: { sendTransactionHash: tx } })).toBe(tx);
    for (const value of [
      undefined,
      1,
      tx.slice(2),
      tx + "ab",
      "0x" + "zz".repeat(32),
    ]) {
      expect(
        sentTransactionHash({ info: { sendTransactionHash: value } }),
      ).toBeUndefined();
    }
    expect(sentTransactionHash(null)).toBeUndefined();
  });

  it("reconciles late receipts before treating the proof as expired", () => {
    const chain = {
      chainTime: 901n,
      spent: (nf: string) => nf === "second",
      spentBy: () => tx,
      inserted: (cm: string) => cm === "change" || cm === "recipient",
    };
    const mined = payment();
    const replaced = payment({ id: "retry", commitments: ["other", "change"] });
    const expired = payment({ id: "unspent", nullifiers: ["third"] });
    const records = [mined, replaced, expired];
    expect(reconcileInFlightRecords(records, chain, 902_000)).toBe(true);
    expect(mined).toMatchObject({ state: "mined", transactionHash: tx });
    expect(replaced).toMatchObject({ state: "replaced", replacedBy: tx });
    expect(expired.state).toBe("expired");
    expect(reconcileInFlightRecords(records, chain, 903_000)).toBe(false);
    expect(records.map((r) => r.updatedAt)).toEqual([
      902_000, 902_000, 902_000,
    ]);
  });

  it("does not classify an unspent proof as expired at the exact deadline", () => {
    const record = payment({ via: "relayer" });
    const view = { chainTime: 900n, spent: () => false, inserted: () => false };
    expect(reconcileInFlightRecords([record], view)).toBe(false);
    expect(holdsNotes(record, view.chainTime)).toBe(true);
  });

  it.each([false, true])(
    "restoring a stopped prompt in any order respects the broadcast's release (%s)",
    (released) => {
      const prompt = payment({ state: "submitted" });
      const stopped = { ...prompt, released: true as const, notes: [] };
      const sent = payment({
        state: "broadcast",
        transactionHash: tx,
        ...(released ? { released: true, notes: [] } : {}),
      });
      // Try all six delivery orders. One device stopped the signing prompt,
      // another received the hash and may have confirmed a revert.
      const copies = [prompt, stopped, sent];
      for (const first of copies) {
        for (const last of copies) {
          if (first === last) continue;
          const middle = copies.find(
            (copy) => copy !== first && copy !== last,
          )!;
          const restored = mergeInFlight(mergeInFlight(first, middle), last);
          expect(restored.transactionHash).toBe(tx);
          expect(restored.notes).toEqual(sent.notes);
          // The ten-minute prompt grace period is over. A known broadcast
          // still holds both inputs through the proof deadline, inclusively.
          expect(reservedByInFlight([restored], sent.deadline)).toEqual(
            new Set(released ? [] : [...prompt.notes, ...prompt.nullifiers]),
          );
          expect(holdsNotes(restored, sent.deadline + 1n)).toBe(false);
        }
      }
    },
  );

  it("keeps a cancelled input released in either backup order", () => {
    const original = payment();
    const restored = payment({ notes: ["two"], updatedAt: 200_000 });
    for (const merged of [
      mergeInFlight(original, restored),
      mergeInFlight(restored, original),
    ]) {
      expect(merged.notes).toEqual(["two"]);
      expect(merged.createdAt).toBe(original.createdAt);
      expect(merged.updatedAt).toBe(restored.updatedAt);
    }
    expect(original.notes).toEqual(["one", "two"]);
  });

  it("retains open records and discards final history only at the retention boundary", () => {
    const open = payment();
    const recent = payment({ id: "last", state: "mined", updatedAt: 900_001 });
    const old = payment({ id: "old", state: "replaced", updatedAt: 900_000 });
    expect(compactInFlight([old, recent, open], 910_000, 10_000)).toEqual([
      recent,
      open,
    ]);
    expect(compactInFlight(undefined)).toEqual([]);
  });
});
