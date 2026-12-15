// Unit tests of the hash-based SDK's pure parts: positions, the input planner, the pool view and
// the adapter hashes' encodings.
import { AbiCoder, ZeroAddress, ZeroHash, id, keccak256 } from "ethers";
import { describe, expect, it } from "vitest";
import { convertHash } from "./convert.js";
import { PoolView, type PoolEvent } from "./history.js";
import {
  intentAmountAt,
  intentFee,
  intentTuple,
  intentFromWire,
  intentHash,
  intentToWire,
  validateIntentTerms,
  type IntentTerms,
} from "./intent.js";
import {
  InsufficientSharesError,
  consolidationSteps,
  namedNotes,
  partitionInputs,
  pickInputs,
  planSpend,
} from "./planner.js";
import { reservedByInFlight, type InFlightRecord } from "./inFlight.js";
import {
  isEth,
  otherMode,
  positionHex,
  positionId,
  positionOf,
  samePosition,
} from "./position.js";
import {
  checkRfqLeg,
  legPays,
  pvNullifier,
  rfqLegData,
  rfqTermsTuple,
  rfqTradeHash,
} from "./rfq.js";

const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const notes = (...shares: number[]) =>
  shares.map((s, index) => ({ shares: BigInt(s), index }));

describe("positions", () => {
  it("packs token and mode", () => {
    expect(positionId(ZeroAddress, "idle")).toBe(ZeroHash);
    const aave = positionId(USDC, "aave");
    expect(BigInt(aave)).toBe(BigInt(USDC) | (1n << 160n));
    expect(positionOf(aave)).toEqual({ token: USDC, mode: "aave" });
    expect(otherMode(aave)).toBe(positionId(USDC, "idle"));
    expect(positionHex(BigInt(aave))).toBe(aave);
    expect(samePosition(aave, BigInt(aave))).toBe(true);
    expect(samePosition(aave, otherMode(aave))).toBe(false);
    expect(isEth(aave)).toBe(false);
    expect(isEth(otherMode(ZeroHash))).toBe(true);
    expect(() => positionOf(2n << 160n)).toThrow();
  });
});

describe("planner", () => {
  it("tells notes with one commitment apart by leaf index", () => {
    // Two deposits of one amount through one deposit address: one commitment, two leaves.
    const cm = "0x" + "5f".repeat(32);
    const held = [113, 114, 115].map((index) => ({ cm, index, shares: 29n }));
    expect(
      namedNotes(held, [cm, cm.toUpperCase().replace("0X", "0x")]).map(
        (n) => n.index,
      ),
    ).toEqual([113, 114]);
    expect(() => namedNotes(held, [cm, cm, cm, cm])).toThrow(
      "is not spendable",
    );
  });
  it("holds an in-flight action's notes by nullifier, not by commitment", () => {
    const record = {
      state: "submitted",
      deadline: 10n,
      createdAt: 0,
      nullifiers: ["0xaa"],
      notes: ["0xcm"],
    } as unknown as InFlightRecord;
    const held = reservedByInFlight([record], 5n);
    expect(held.has("0xaa")).toBe(true);
    expect(reservedByInFlight([record], 11n).has("0xaa")).toBe(false);
  });
  it("takes the smallest note that holds the amount", () => {
    expect(pickInputs(notes(5, 9, 7), 6n)!.map((n) => n.shares)).toEqual([7n]);
  });
  it("takes the two largest when no one note does", () => {
    expect(pickInputs(notes(5, 9, 7), 15n)!.map((n) => n.shares)).toEqual([
      9n,
      7n,
    ]);
  });
  it("prefers a committed pair over one newer input and falls back when necessary", () => {
    const free = notes(5, 5, 5, 12);
    const committed = (n: { index: number }) => n.index < 3;
    const pick = (amount: bigint) =>
      pickInputs(free, amount, committed)?.map((n) => n.index);
    expect(pick(9n)).toEqual([0, 1]);
    // The first three cover 11 together, but one proof only spends two.
    expect(pick(11n)).toEqual([3]);
    expect(pick(16n)).toEqual([3, 0]);
    expect(pick(18n)).toBeUndefined();
    expect(() => pick(28n)).toThrow(InsufficientSharesError);
  });
  it("asks for a consolidation when more notes hold it", () => {
    expect(pickInputs(notes(5, 9, 7), 20n)).toBeUndefined();
    expect(() => pickInputs(notes(5, 9, 7), 22n)).toThrow(
      InsufficientSharesError,
    );
  });
  it("consolidates the largest eight, as often as needed", () => {
    const plan = planSpend(notes(...Array(20).fill(1)), 19n);
    expect(plan.inputs).toBeUndefined();
    expect(plan.consolidations.map((c) => c.length)).toEqual([8, 8, 6]);
    const merged = plan.consolidations[1].filter((n) => "merged" in n);
    expect(merged).toHaveLength(1);
    expect(planSpend(notes(1, 2, 3), 5n).consolidations).toEqual([]);
    expect(consolidationSteps(1)).toBe(0);
    expect(consolidationSteps(8)).toBe(1);
    expect(consolidationSteps(9)).toBe(2);
    expect(consolidationSteps(22)).toBe(3);
  });
});

const at = (block: number) => ({ block, index: 0, tx: ZeroHash });
const cm = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
describe("pool view", () => {
  const logs: PoolEvent[] = [
    {
      ...at(1),
      event: "PositionRegistered",
      positionId: ZeroHash,
      token: ZeroAddress,
      mode: 0,
    },
    {
      ...at(2),
      event: "Deposit",
      positionId: ZeroHash,
      cm: cm(1),
      leaf: 0,
      amount: "5",
      shares: "5",
      hint: ZeroHash,
    },
    { ...at(3), event: "RootCommitted", root: cm(100), leaves: 1 },
    {
      ...at(4),
      event: "Transact",
      nf: [cm(10), cm(11)],
      cm: [cm(2), cm(3), cm(4)],
      firstIndex: 1,
      memoHash: ZeroHash,
      hint: cm(7),
    },
    { ...at(5), event: "RootCommitted", root: cm(101), leaves: 4 },
    {
      ...at(6),
      event: "Consolidate",
      nf: [cm(12)],
      cm: cm(5),
      leaf: 4,
      memoHash: ZeroHash,
      hint: ZeroHash,
    },
  ];
  const view = new PoolView(
    { number: 7, hash: ZeroHash, timestamp: 1000 },
    logs,
  );
  it("places leaves and nullifiers", () => {
    expect(view.leaves).toEqual([cm(1), cm(2), cm(3), cm(4), cm(5)]);
    expect(view.isSpent(cm(11))).toBe(true);
    expect(view.indexOf(cm(4))).toBe(3);
  });
  it("names committed roots: the latest for a spend, the oldest for a refund", () => {
    expect(view.committedRoot(1)!.root).toBe(cm(101));
    expect(view.firstRoot(1)!.root).toBe(cm(100));
    expect(view.committedRoot(5)).toBeUndefined();
    expect(view.witnessLeaves(2)).toEqual([`0 ${cm(1)} ${cm(2)}`]);
  });
  it("gives rebuild only what it reads", () => {
    const r = view.rebuildLogs();
    expect(r.positions).toEqual([ZeroHash]);
    expect(r.logs.map((l) => l.event)).toEqual([
      "Deposit",
      "Transact",
      "Consolidate",
    ]);
    expect("hint" in r.logs[0]).toBe(false);
    expect(r.logs[1]).toMatchObject({ hint: cm(7), firstIndex: 1 });
  });
  it("refuses a gap", () => {
    expect(
      () =>
        new PoolView({ number: 1, hash: ZeroHash, timestamp: 0 }, [
          logs[0],
          logs[3],
        ]),
    ).toThrow(/missing/);
  });
});

describe("adapter hashes", () => {
  const coder = AbiCoder.defaultAbiCoder();
  const terms: IntentTerms = {
    sellPosition: positionId(USDC, "idle"),
    sellShares: 1000n,
    buyPosition: positionId(ZeroAddress, "idle"),
    startAmount: 200n,
    endAmount: 100n,
    auctionStart: 10n,
    auctionEnd: 20n,
    expiresAt: 30n,
    receivePrecommitment: cm(9),
    nonce: cm(8),
  };
  it("an intent hash is abi.encode of the domain, chain, adapter and ten words", () => {
    const adapter = "0x00000000000000000000000000000000000000a1";
    const words = coder.encode(
      [
        "bytes32",
        "uint256",
        "address",
        "uint256",
        "uint128",
        "uint256",
        "uint128",
        "uint128",
        "uint64",
        "uint64",
        "uint64",
        "bytes32",
        "bytes32",
      ],
      [
        id("pq3.intent.dutch"),
        1n,
        adapter,
        BigInt(terms.sellPosition),
        1000n,
        0n,
        200n,
        100n,
        10n,
        20n,
        30n,
        cm(9),
        cm(8),
      ],
    );
    expect(intentHash(1n, adapter, terms)).toBe(keccak256(words));
    validateIntentTerms(terms, 30n);
    expect(() => validateIntentTerms(terms, 31n)).toThrow(/expired/);
    expect(intentAmountAt(terms, 5n)).toBe(200n);
    expect(intentAmountAt(terms, 15n)).toBe(150n);
    expect(intentAmountAt(terms, 25n)).toBe(100n);
    const intent = {
      terms,
      proof: "0x01",
      pv: Array(124).fill(1n),
      memoHash: ZeroHash,
      hint: ZeroHash,
    };
    expect(
      intentFromWire(JSON.parse(JSON.stringify(intentToWire(intent)))),
    ).toEqual(intent);
  });
  it("rounds an auction in the seller's favour and the fee down in base units", () => {
    const short = { ...terms, auctionEnd: 13n };
    expect(
      [10n, 11n, 12n, 13n].map((time) => intentAmountAt(short, time)),
    ).toEqual([200n, 167n, 134n, 100n]);
    expect(intentFee(399n, 25n)).toBe(0n);
    expect(intentFee(400n, 25n)).toBe(1n);
    expect(() => intentFee(400n, -1n)).toThrow("Fee too high");
    expect(() => intentFee(400n, 26n)).toThrow("Fee too high");
    expect(() => validateIntentTerms({ ...terms, auctionEnd: 31n })).toThrow(
      /past the expiry/,
    );
    expect(() =>
      validateIntentTerms({ ...terms, buyPosition: terms.sellPosition }),
    ).toThrow(/one position/);
  });

  it("keeps intent public values in order and rejects a different width on both interfaces", () => {
    const intent = {
      terms,
      proof: "0x0102",
      pv: Array.from({ length: 124 }, (_, i) => BigInt(i)),
      memoHash: cm(7),
      hint: cm(6),
    };
    expect(intentTuple(intent)).toEqual([
      [BigInt(USDC), 1000n, 0n, 200n, 100n, 10n, 20n, 30n, cm(9), cm(8)],
      intent.proof,
      intent.pv,
      intent.memoHash,
      intent.hint,
    ]);
    for (const pv of [intent.pv.slice(1), [...intent.pv, 124n]]) {
      const shortOrLong = { ...intent, pv };
      expect(() => intentTuple(shortOrLong)).toThrow(/124 public values/);
      expect(() => intentFromWire(intentToWire(shortOrLong))).toThrow(
        /124 public values/,
      );
    }
  });

  it("checks the RFQ payee and relayer before encoding a leg for settlement", () => {
    const relayer = "0x00000000000000000000000000000000000000a1";
    const pv: bigint[] = Array(124).fill(0n);
    pv[63] = 42n << 8n;
    const leg = {
      proof: "0xabcd",
      pv,
      relayer,
      fee: 9n,
      memoHash: cm(2),
      hint: cm(3),
    };
    const pays = cm(42);
    checkRfqLeg(leg, { pays, relayer });
    checkRfqLeg({ ...leg, relayer: ZeroAddress }, { pays });
    expect(() => checkRfqLeg(leg, { pays })).toThrow(/another relayer/);
    expect(() => checkRfqLeg(leg, { pays: cm(43), relayer })).toThrow(
      /another note/,
    );
    expect(rfqLegData(leg)).toBe(
      coder.encode(
        ["tuple(bytes,uint256[124],address,uint256,bytes32,bytes32)"],
        [["0xabcd", pv, relayer, 9n, cm(2), cm(3)]],
      ),
    );
    const short = { ...leg, pv: pv.slice(1) };
    expect(() => checkRfqLeg(short, { pays, relayer })).toThrow(
      /124 public values/,
    );
    expect(() => rfqLegData(short)).toThrow(/124 public values/);
  });

  it("trade and convert hashes", () => {
    const adapter = "0x00000000000000000000000000000000000000b2";
    const trade = {
      makerNote: cm(1),
      takerNote: cm(2),
      deadline: 9n,
      nonce: cm(3),
    };
    expect(rfqTermsTuple(trade)).toEqual([cm(1), cm(2), 9n, cm(3)]);
    expect(rfqTradeHash(1n, adapter, trade)).toBe(
      keccak256(
        coder.encode(
          [
            "bytes32",
            "uint256",
            "address",
            "bytes32",
            "bytes32",
            "uint256",
            "bytes32",
          ],
          [id("pq3.rfq"), 1n, adapter, cm(1), cm(2), 9n, cm(3)],
        ),
      ),
    );
    expect(convertHash(1n, adapter, positionId(USDC, "aave"), cm(4))).toBe(
      keccak256(
        coder.encode(
          ["bytes32", "uint256", "address", "uint256", "bytes32"],
          [
            id("pq3.convert"),
            1n,
            adapter,
            BigInt(positionId(USDC, "aave")),
            cm(4),
          ],
        ),
      ),
    );
  });
  it("reads digests in little-endian byte pairs from public values", () => {
    const pv = Array.from({ length: 124 }, (_, i) => i);
    expect(pvNullifier(pv, 0)).toBe(
      "0x10001100120013001400150016001700180019001a001b001c001d001e001f00",
    );
    expect(legPays(pv).startsWith("0x30003100")).toBe(true);
    pv[32] = 0x10000;
    expect(() => pvNullifier(pv, 1)).toThrow(/digest limb/);
    pv[48] = -1;
    expect(() => legPays(pv)).toThrow(/digest limb/);
  });
});

describe("partitionInputs", () => {
  const n = (index: number, shares: bigint) => ({ index, shares });
  const picked = (out: ReturnType<typeof partitionInputs>) =>
    out.spends.map((s) => [s.index, s.inputs.map((x) => x.index)]);

  it("gives each spend its own one or two notes, the tightest fit first", () => {
    const notes = [n(0, 100n), n(1, 40n), n(2, 30n), n(3, 25n), n(4, 60n)];
    const out = partitionInputs(notes, [50n, 30n, 90n, 20n]);
    // 50: the 60 alone; 30: the 30; 90: the 100; 20: the 25.
    expect(picked(out)).toEqual([
      [0, [4]],
      [1, [2]],
      [2, [0]],
      [3, [3]],
    ]);
    expect(out.unfit).toEqual([]);
    const used = out.spends.flatMap((s) => s.inputs);
    expect(new Set(used).size).toBe(used.length);
  });

  it("pairs two notes when none holds a spend alone, and says which spends don't fit", () => {
    const notes = [n(0, 30n), n(1, 30n), n(2, 25n), n(3, 10n)];
    const out = partitionInputs(notes, [50n, 30n, 30n, 5n]);
    // 50: 30 + 25 is the tightest pair; 30: the other 30; 30: only the 10 is left; 5: the 10.
    expect(picked(out)).toEqual([
      [0, [0, 2]],
      [1, [1]],
      [3, [3]],
    ]);
    expect(out.unfit).toEqual([2]);
  });

  it("never spends more than two notes, nor a note twice", () => {
    const notes = [n(0, 10n), n(1, 10n), n(2, 10n)];
    const out = partitionInputs(notes, [25n, 10n]);
    expect(out.unfit).toEqual([0]);
    expect(picked(out)).toEqual([[1, [0]]]);
  });

  it("takes preferred notes first when they hold the spend", () => {
    const notes = [n(0, 50n), n(5, 50n), n(6, 80n)];
    const committed = (x: { index: number }) => x.index < 5;
    const out = partitionInputs(notes, [40n, 40n, 40n], committed);
    expect(picked(out)).toEqual([
      [0, [0]],
      [1, [5]],
      [2, [6]],
    ]);
    expect(() => partitionInputs(notes, [0n])).toThrow(RangeError);
  });
});
