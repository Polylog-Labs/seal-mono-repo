import { describe, expect, it } from "vitest";
import {
  emptyPositionWalletState,
  reservedByInFlight,
  type PositionWalletState,
} from "@seal-pool/sdk/stark";
import {
  decodePoolState,
  encodeAccountDocument,
  encodePoolState,
  mergeDocuments,
  mergePoolStates,
  readAccountDocument,
  rebasePoolState,
  type AccountDocument,
} from "./account-document";
import { canonical } from "./account-codec";
import { AccountFileError } from "./account-file";
import { mergeAppRecords } from "./storage";
import {
  CHAIN_ID,
  POOL,
  h32,
  inFlightRecord,
  sampleState,
} from "../test-support/pool-state";

const json = (state: PositionWalletState) =>
  canonical(JSON.parse(JSON.stringify(encodePoolState(state))));
const roundTrip = (state: PositionWalletState) =>
  decodePoolState(
    JSON.parse(JSON.stringify(encodePoolState(state))),
    String(CHAIN_ID),
    POOL,
  );
const document = (state: PositionWalletState): AccountDocument => ({
  stack: "hash-based",
  exportedAt: 1,
  pools: [{ chainId: String(CHAIN_ID), pool: POOL, state }],
});

describe("a pool's state", () => {
  it("reads back as it was written, but a final action's proof", () => {
    const state = sampleState();
    const read = roundTrip(state);
    const [open, final] = read.inFlight;
    expect(open.request).toEqual(
      JSON.parse(JSON.stringify(state.inFlight[0].request)),
    );
    expect(final.request).toBeUndefined();
    expect(read.intents[0].intent).toEqual(state.intents[0].intent);
    expect(read.inFlight[0].deadline).toBe(1_800_000_000n);
    expect({ ...read, inFlight: [] }).toEqual({ ...state, inFlight: [] });
    expect(json(read)).toBe(json(roundTrip(read)));
  });

  it("restores a stopped wallet prompt without reserving its inputs again", () => {
    const pending = sampleState();
    const record = pending.inFlight[0];
    record.via = "wallet";
    record.state = "submitted";
    delete record.transactionHash;
    delete record.relayer;
    const now = BigInt(Math.floor(record.createdAt / 1000));
    expect(reservedByInFlight(pending.inFlight, now)).toContain(
      record.nullifiers[0],
    );
    const stopped = roundTrip(pending);
    stopped.inFlight[0].released = true;
    stopped.inFlight[0].notes = [];
    for (const merged of [
      mergePoolStates(pending, stopped),
      mergePoolStates(stopped, pending),
    ]) {
      const restored = roundTrip(merged);
      expect(reservedByInFlight(restored.inFlight, now).size).toBe(0);
      expect(restored.inFlight[0]).toMatchObject({
        nullifiers: record.nullifiers,
        commitments: record.commitments,
        released: true,
        notes: [],
      });
    }
  });

  it("reads back a batch slot in flight: its route, what it resends and its release", () => {
    const state = sampleState();
    state.inFlight[0] = {
      ...state.inFlight[0],
      route: "batch",
      resend: {
        witness: {
          publicOut: "40",
          recipient: h32(0x0c).slice(0, 42),
          fee: "5",
        },
        refund: true,
      },
      released: true,
    };
    const read = roundTrip(state);
    expect(read.inFlight[0]).toMatchObject({
      route: "batch",
      resend: state.inFlight[0].resend,
      released: true,
    });
    expect(
      roundTrip({ ...state, inFlight: [state.inFlight[1]] }).inFlight[0],
    ).not.toHaveProperty("route");
  });

  it.each([
    ["another route", { route: "direct" }],
    ["a resend without a witness", { resend: { refund: true } }],
    ["a resend with another field", { resend: { witness: {}, words: "x" } }],
    ["a release that isn't true", { released: false }],
  ])("refuses an in-flight record with %s", (_, patch) => {
    const encoded = JSON.parse(JSON.stringify(encodePoolState(sampleState())));
    Object.assign(encoded.inFlight[0], patch);
    expect(() => decodePoolState(encoded, String(CHAIN_ID), POOL)).toThrow(
      AccountFileError,
    );
  });

  it("encodes integers as decimal strings and digests as lowercase hex", () => {
    const encoded = encodePoolState(sampleState()) as Record<string, never>;
    const intent = (encoded.intents as Record<string, never>[])[0].intent as {
      terms: Record<string, unknown>;
      pv: unknown[];
    };
    expect(intent.terms.sellShares).toBe("100");
    expect(intent.pv[75]).toBe("75");
    expect((encoded.inFlight as Record<string, unknown>[])[0].deadline).toBe(
      "1800000000",
    );
  });

  it("reads an intent whose whole numbers a writer left as JSON numbers", () => {
    const encoded = JSON.parse(JSON.stringify(encodePoolState(sampleState())));
    const terms = encoded.intents[0].intent.terms;
    terms.auctionStart = Number(terms.auctionStart);
    terms.expiresAt = Number(terms.expiresAt);
    const read = decodePoolState(encoded, String(CHAIN_ID), POOL);
    expect(read.intents[0].intent.terms.expiresAt).toBe(1_700_003_600n);
  });

  it("reads an RFQ leg whose writer didn't know what it receives", () => {
    const encoded = JSON.parse(JSON.stringify(encodePoolState(sampleState())));
    delete encoded.legs[0].receives;
    const read = decodePoolState(encoded, String(CHAIN_ID), POOL);
    expect(read.legs[0].receives).toBe("");
    expect(
      (encodePoolState(read) as { legs: Record<string, unknown>[] }).legs[0],
    ).not.toHaveProperty("receives");
  });

  it.each([
    ["an unknown field", (s: Record<string, any>) => (s.pool = POOL)],
    ["a note's unknown field", (s: Record<string, any>) => (s.notes[0].x = 1)],
    [
      "uppercase hex",
      (s: Record<string, any>) => (s.notes[0].cm = s.notes[0].cm.toUpperCase()),
    ],
    [
      "a field element out of range",
      (s: Record<string, any>) => (s.notes[0].blind[0] = 2_130_706_433),
    ],
    ["shares as a number", (s: Record<string, any>) => (s.notes[0].shares = 5)],
    [
      "a note with no opening",
      (s: Record<string, any>) => delete s.notes[0].blind,
    ],
    [
      "a short request nonce",
      (s: Record<string, any>) => (s.requests[0].nonce = "0x07"),
    ],
    [
      "an intent with 75 public values",
      (s: Record<string, any>) => s.intents[0].intent.pv.pop(),
    ],
    [
      "an unknown in-flight state",
      (s: Record<string, any>) => (s.inFlight[0].state = "lost"),
    ],
  ])("refuses %s", (_, damage) => {
    const encoded = JSON.parse(JSON.stringify(encodePoolState(sampleState())));
    damage(encoded);
    expect(() => decodePoolState(encoded, String(CHAIN_ID), POOL)).toThrow(
      AccountFileError,
    );
  });
});

describe("merging two copies", () => {
  const a = sampleState();
  const b = sampleState();
  // b: one more note, a request's later reservation, the cancellation, the action moved on, and
  // an announced payment b imported as a note.
  b.notes.push({
    position: h32(0x10),
    shares: "9",
    cm: h32(0x80),
    blind: [1, 2, 3, 4, 5, 6, 7],
    source: "received",
  });
  b.requests[1].until = 1_900_000_000;
  b.intents[0].cancelled = h32(0x99);
  b.inFlight[0] = {
    ...inFlightRecord(0x60, "mined"),
    updatedAt: 1_800_000_000_000,
  };
  b.memosScanned = 40;
  a.intents[0].cancelled = "pending";
  a.legs[0].receives = "";
  a.sent[1].tx = h32(0x35);

  it("keeps every record either holds, each once", () => {
    const merged = mergePoolStates(a, b);
    expect(merged.notes.map((n) => n.cm)).toContain(h32(0x80));
    expect(merged.notes).toHaveLength(4);
    // Announced, then received: it goes.
    expect(merged.announced).toEqual([]);
    expect(merged.requests[1].until).toBe(1_900_000_000);
    expect(merged.intents[0].cancelled).toBe(h32(0x99));
    expect(merged.inFlight[0].state).toBe("mined");
    expect(merged.legs[0].receives).toBe(h32(0x52));
    expect(merged.sent[1].tx).toBe(h32(0x35));
    expect(merged.memosScanned).toBe(40);
  });

  it("gives one result whatever the order and however often", () => {
    const ab = mergePoolStates(a, b);
    expect(json(mergePoolStates(b, a))).toBe(json(ab));
    expect(json(mergePoolStates(ab, a))).toBe(json(ab));
    expect(json(mergePoolStates(ab, ab))).toBe(json(ab));
    const c = sampleState();
    c.notes = [];
    c.inFlight = [inFlightRecord(0x90, "proved")];
    expect(json(mergePoolStates(mergePoolStates(a, b), c))).toBe(
      json(mergePoolStates(a, mergePoolStates(b, c))),
    );
  });

  it("keeps a finished order without its proof, whichever copy still has it", () => {
    const full = sampleState({ proofBytes: 79_000 });
    const finished = structuredClone(full);
    finished.intents[0].intent.proof = "0x";
    expect(roundTrip(finished).intents).toEqual(finished.intents);
    expect(
      JSON.stringify(encodePoolState({ ...finished, inFlight: [] })).length,
    ).toBeLessThan(8_000);
    expect(mergePoolStates(full, finished).intents).toEqual(finished.intents);
    expect(mergePoolStates(finished, full).intents).toEqual(finished.intents);
    // A cancellation was started on the older device only. Its pending flag sorts
    // before the proof, but must not bring that proof back into the account.
    full.intents[0].cancelled = "pending";
    for (const merged of [
      mergePoolStates(full, finished),
      mergePoolStates(finished, full),
      rebasePoolState(finished, full, full),
    ]) {
      expect(merged.intents[0].cancelled).toBe("pending");
      expect(merged.intents[0].intent.proof).toBe("0x");
    }
  });

  it("leaves out a payment link's key that doesn't open its note, so the right one wins (#383)", () => {
    // A payment-link key of seal-core's vectors (crates/seal-core/testdata/keys.json).
    const sk = [
      1444796489, 933348683, 1767919527, 788393587, 1139701283, 1054715272,
      1233423447, 1206566704,
    ];
    const pk =
      "0x7bf4ccaf580edc563b3d5ebf4a00bd147c35ba804ec2d33933723df208c51cf1";
    const link = (key: number[]) => {
      const state = sampleState();
      const note = state.notes[1];
      state.notes[1] = {
        ...note,
        pending: { ...note.pending!, recipientPk: pk },
        sk: key,
        source: "link",
      };
      return state;
    };
    const read = (state: PositionWalletState) =>
      readAccountDocument(
        JSON.parse(JSON.stringify(encodeAccountDocument(document(state)))),
      );
    const right = read(link(sk));
    const altered = read(link([1, 2, 3, 4, 5, 6, 7, 8]));
    expect(right.pools[0].state.notes[1].sk).toEqual(sk);
    expect(altered.pools[0].state.notes[1]).not.toHaveProperty("sk");
    expect(altered.pools[0].state.notes[1].pending?.recipientPk).toBe(pk);
    for (const [a, b] of [
      [altered, right],
      [right, altered],
    ])
      expect(
        mergeDocuments(a, b, mergeAppRecords).pools[0].state.notes[1].sk,
      ).toEqual(sk);
  });

  it("refuses copies of two pools", () => {
    expect(() =>
      mergePoolStates(
        a,
        emptyPositionWalletState(CHAIN_ID, h32(1).slice(0, 42)),
      ),
    ).toThrow("different pools");
  });

  it("joins both copies' app records, and keeps one it doesn't know", () => {
    const a = { contacts: [], recoverySavedAt: 5, later: "kept" };
    const b = { recoverySavedAt: 9, announcedPayments: [h32(1)] };
    const merged = mergeAppRecords(a, b);
    expect(merged).toEqual({
      contacts: [],
      recoverySavedAt: 9,
      later: "kept",
      announcedPayments: [h32(1)],
    });
    expect(mergeAppRecords(merged, b)).toEqual(merged);
    expect(mergeAppRecords(undefined, b)).toEqual(b);
  });

  it("keeps the earliest creation block of the same deployment in either order", () => {
    const block = (number: number) => ({
      creationBlock: {
        chainId: 1,
        deploymentId: "pool",
        number,
        hash: h32(number),
      },
    });
    expect(mergeAppRecords(block(20), block(10))).toEqual(block(10));
    expect(mergeAppRecords(block(10), block(20))).toEqual(block(10));
    const other = block(5);
    other.creationBlock.deploymentId = "other";
    expect(mergeAppRecords(block(10), other)).toEqual(block(10));
  });

  it("joins documents pool by pool", () => {
    const other = emptyPositionWalletState(1n, "0x" + "c3".repeat(20));
    const merged = mergeDocuments(
      { ...document(a), name: "Savings", createdAt: 5 },
      {
        ...document(b),
        exportedAt: 9,
        createdAt: 3,
        pools: [
          ...document(b).pools,
          { chainId: "1", pool: other.pool, state: other },
        ],
      },
      mergeAppRecords,
    );
    expect(merged.pools.map((p) => p.chainId).sort()).toEqual(
      ["1", String(CHAIN_ID)].sort(),
    );
    expect(merged).toMatchObject({
      name: "Savings",
      createdAt: 3,
      exportedAt: 9,
    });
    const read = readAccountDocument(
      JSON.parse(JSON.stringify(encodeAccountDocument(merged))),
    );
    expect(read.pools).toHaveLength(2);
  });

  it("refuses a document that lists one pool twice", () => {
    const encoded = encodeAccountDocument(document(a)) as { pools: unknown[] };
    encoded.pools.push(encoded.pools[0]);
    expect(() => readAccountDocument(encoded)).toThrow("listed twice");
  });
});

describe("a wallet's save over a slot another writer changed", () => {
  it("keeps a corrected payment link across a concurrent save in either order", () => {
    const base = sampleState();
    const unrelated = sampleState();
    unrelated.requests = [];
    const updated = sampleState();
    const replacement = Array(8).fill(8);
    updated.notes[2].sk = replacement;
    for (const [current, next] of [
      [updated, unrelated],
      [unrelated, updated],
    ]) {
      const saved = rebasePoolState(current, base, next);
      expect(saved.notes.find((n) => n.cm === base.notes[2].cm)?.sk).toEqual(
        replacement,
      );
    }
  });

  it("keeps what it never saw and drops what it removed", () => {
    const base = sampleState();
    const current = sampleState();
    current.notes.push({
      position: h32(0x10),
      shares: "1",
      cm: h32(0xa0),
      blind: [1, 1, 1, 1, 1, 1, 1],
      source: "received",
    });
    const next = sampleState();
    next.announced = [];
    next.requests = next.requests.slice(1);
    const saved = rebasePoolState(current, base, next);
    expect(saved.notes.map((n) => n.cm)).toContain(h32(0xa0));
    expect(saved.announced).toEqual([]);
    expect(saved.requests).toHaveLength(1);
  });
});

it("measures a typical document", () => {
  // A real proof is about 75 KB; an open intent and an action in flight carry one each.
  const quiet = sampleState();
  quiet.intents = [];
  quiet.inFlight = quiet.inFlight.filter((r) => r.state === "mined");
  const busy = sampleState({ proofBytes: 75_000 });
  const size = (state: PositionWalletState) =>
    JSON.stringify(encodeAccountDocument(document(state))).length;
  expect(size(quiet)).toBeLessThan(8_000);
  // Hex doubles the proofs: two of them, and the document still fits a 1 MiB backup many times.
  expect(size(busy)).toBeLessThan(310_000);
});
