import { describe, expect, it } from "vitest";
import {
  emptyPositionWalletState,
  type InFlightRecord,
  type PositionWalletState,
} from "@seal-pool/sdk/stark";
import { compactPoolState } from "./account-compaction";
import { encryptVault, newVault, VaultSizeError } from "./storage";
import { addsOptional } from "./wallet-storage";
import { vaultKeysFromPhrase } from "./account-root";
import { MAX_BACKUP_FILE } from "./account-backup-crypto";
import {
  CHAIN_ID,
  POOL,
  h32,
  inFlightRecord,
  sampleState,
} from "../test-support/pool-state";

const DAY = 86_400_000;
const hx = (n: number) => "0x" + n.toString(16).padStart(64, "0");
/** A recipient's memo as the issue measured it: about 1.5 KB. */
const memo = "0x" + "ab".repeat(1502);

/** `n` direct payments sent, each landed (`tx`) with its memo and its in-flight record. */
function history(n: number, endedAt = 1_766_000_000_000) {
  const state = emptyPositionWalletState(CHAIN_ID, POOL);
  for (let i = 0; i < n; i++) {
    state.sent.push({
      kind: "direct",
      position: hx(1),
      shares: "123456789012345678",
      cm: hx(1e7 + i),
      precommitment: hx(2e7 + i),
      recipientPk: hx(3),
      blind: [1234567, 2345678, 345678, 456789, 567890, 678901, 789012],
      memo,
      tx: hx(3e7 + i),
    } as PositionWalletState["sent"][number]);
    state.inFlight.push({
      ...inFlightRecord(0, "mined"),
      id: hx(4e7 + i),
      operation: "direct",
      createdAt: endedAt,
      updatedAt: endedAt,
      nullifiers: [hx(5e7 + i), hx(6e7 + i)],
      commitments: [hx(1e7 + i), hx(7e7 + i), hx(8e7 + i)],
      notes: [hx(9e7 + i)],
      transactionHash: hx(3e7 + i),
    });
  }
  return state;
}

async function vault() {
  const { keys } = await vaultKeysFromPhrase(`${"abandon ".repeat(23)}art`);
  const key = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(32),
    "AES-GCM",
    false,
    ["encrypt", "decrypt"],
  );
  const saved = (state: PositionWalletState) =>
    encryptVault({ ...newVault(keys), sealWallet: state }, key).then(
      (text) => text.length,
    );
  return saved;
}

describe("a saved account's size (#368)", () => {
  it("doesn't keep a landed payment's memo or its finished action, so the relayer backup holds a long history", async () => {
    const saved = await vault();
    const [none, hundred, many] = await Promise.all(
      [0, 100, 500].map((n) => saved(history(n))),
    );
    // Before: about 5.8 KB a payment, and the backup slot full after about 179 payments.
    expect((many - hundred) / 400).toBeLessThan(1_000);
    expect(many).toBeLessThan(MAX_BACKUP_FILE);
    expect(none).toBeLessThan(hundred);
  });

  it("still saves an order's cancellation after a long history beside open orders", async () => {
    const saved = await vault();
    const state = history(1_000);
    const [order] = sampleState({ proofBytes: 79_300 }).intents;
    state.intents = Array.from({ length: 31 }, (_, i) => ({
      ...order,
      id: hx(0xa0000 + i),
      expiresAt: 9_000_000_000,
      nullifiers: [hx(0xb0000 + i)],
    }));
    const cancel = {
      ...inFlightRecord(0x60, "proved", 79_300),
      operation: "split" as const,
      nullifiers: [hx(0xb0000), hx(0xc0000)],
    };
    state.inFlight.push(cancel);
    // Before: the record of the cancellation couldn't be saved, so it was never submitted.
    await expect(saved(state)).resolves.toBeGreaterThan(0);
    await expect(
      saved({
        ...state,
        intents: Array.from({ length: 60 }, (_, i) => ({
          ...order,
          id: hx(0xd0000 + i),
        })),
      }),
    ).rejects.toBeInstanceOf(VaultSizeError);
  });
});

describe("what a saved copy leaves out", () => {
  const now = 1_800_000_000_000;
  const ended = (
    id: number,
    state: InFlightRecord["state"],
    age: number,
    extra: Partial<InFlightRecord> = {},
  ): InFlightRecord => ({
    ...inFlightRecord(id, state),
    updatedAt: now - age,
    ...extra,
  });

  it("drops an action that ended more than 30 days ago, and keeps any still open", () => {
    const state = emptyPositionWalletState(CHAIN_ID, POOL);
    const open = ended(0x10, "submitted", 400 * DAY);
    const recent = ended(0x20, "mined", 29 * DAY);
    const old = ended(0x30, "mined", 31 * DAY);
    const expired = ended(0x40, "expired", 31 * DAY);
    state.inFlight = [open, recent, old, expired];
    expect(compactPoolState(state, now).inFlight).toEqual([open, recent]);
  });

  it("keeps the claim or reclaim of a payment this account sent: it says the payment came back", () => {
    const state = sampleState();
    const [payment] = state.sent;
    const reclaim = ended(0x90, "mined", 400 * DAY, {
      operation: "reclaim",
      notes: [payment.cm],
    });
    const claim = ended(0xa0, "mined", 400 * DAY, { operation: "claim" });
    state.inFlight = [reclaim, claim];
    expect(compactPoolState(state, now).inFlight).toEqual([reclaim]);
  });

  it("keeps that an order was cancelled once its cancellation's record goes", () => {
    const state = sampleState();
    const [order] = state.intents;
    const cancellation = ended(0x90, "mined", 400 * DAY, {
      operation: "split",
      nullifiers: [order.nullifiers[0], h32(0x91)],
      transactionHash: h32(0x9f).toUpperCase().replace("0X", "0x"),
    });
    state.inFlight = [cancellation];
    const saved = compactPoolState(state, now);
    expect(saved.inFlight).toEqual([]);
    expect(saved.intents[0].cancelled).toBe(h32(0x9f));
    // Without the transaction's hash the record stays.
    const unnamed = { ...cancellation, transactionHash: undefined };
    state.inFlight = [unnamed];
    expect(compactPoolState(state, now).inFlight).toEqual([unnamed]);
    expect(state.intents[0].cancelled).toBeUndefined();
  });

  it("drops a landed payment's memo and nothing else of what the account sent", () => {
    const state = sampleState();
    const undelivered = {
      ...state.sent[0],
      cm: h32(0x35),
      tx: undefined,
    };
    state.sent.push(undelivered);
    const saved = compactPoolState(state, now);
    const { memo: _memo, ...landed } = state.sent[0];
    expect(saved.sent).toEqual([landed, state.sent[1], undelivered]);
    // A reclaimable payment keeps the opening that reclaims it.
    expect(saved.sent[0].pending).toEqual(state.sent[0].pending);
    expect(saved.notes).toEqual(state.notes);
    expect(saved.legs).toEqual(state.legs);
    expect(saved.announced).toEqual(state.announced);
  });

  it("drops an RFQ precommitment a day past its hold, and never a direct one", () => {
    const state = sampleState();
    const [direct, rfq] = state.requests;
    const seconds = (rfq.until! + 86_400) * 1000;
    expect(compactPoolState(state, seconds).requests).toEqual([direct, rfq]);
    expect(compactPoolState(state, seconds + 1000).requests).toEqual([direct]);
  });

  it("leaves the wallet's own state as it is, and leaves nothing more out a second time", () => {
    const state = sampleState();
    state.inFlight[1].updatedAt = now - 31 * DAY;
    const before = structuredClone(state);
    const once = compactPoolState(state, now);
    expect(state).toEqual(before);
    expect(compactPoolState(once, now)).toEqual(once);
    expect(once.inFlight).toEqual([state.inFlight[0]]);
  });
});

describe("what a nearly full account still saves", () => {
  const base = sampleState();
  const [order] = base.intents;
  const action = (
    operation: InFlightRecord["operation"],
    nullifiers = [h32(0x91), h32(0x92)],
  ): PositionWalletState => ({
    ...base,
    inFlight: [
      ...base.inFlight,
      { ...inFlightRecord(0x90, "proved"), operation, nullifiers },
    ],
  });

  it("waits with new payments, splits, conversions, orders and RFQ precommitments", () => {
    for (const operation of ["transfer", "direct", "split", "convert"] as const)
      expect(addsOptional(base, action(operation))).toBe(true);
    expect(
      addsOptional(base, {
        ...base,
        intents: [...base.intents, { ...order, id: h32(0x99) }],
      }),
    ).toBe(true);
    expect(
      addsOptional(base, {
        ...base,
        requests: [
          ...base.requests,
          { nonce: "0x" + "09".repeat(16), pre: h32(0x22), purpose: "rfq" },
        ],
      }),
    ).toBe(true);
  });

  it("takes a cancellation, a withdrawal, a claim, a direct request and what a sync changes", () => {
    expect(addsOptional(base, action("split", [order.nullifiers[0]]))).toBe(
      false,
    );
    for (const operation of [
      "withdraw",
      "consolidate",
      "claim",
      "reclaim",
    ] as const)
      expect(addsOptional(base, action(operation))).toBe(false);
    expect(
      addsOptional(base, {
        ...base,
        requests: [
          ...base.requests,
          { nonce: "0x" + "09".repeat(16), pre: h32(0x22), purpose: "direct" },
        ],
      }),
    ).toBe(false);
    const synced = structuredClone(base);
    synced.inFlight[0].state = "mined";
    synced.notes.push({ ...base.notes[0], cm: h32(0x19) });
    expect(addsOptional(base, synced)).toBe(false);
  });
});
