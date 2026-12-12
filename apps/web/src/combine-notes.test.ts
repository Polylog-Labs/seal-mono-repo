import { describe, expect, it } from "vitest";
import {
  combineSteps,
  collectionSummary,
  combinedText,
  positionNotes,
  unfinishedCombines,
  unfinishedText,
  unfinishedWait,
} from "./combine-notes";

const USDC_AAVE = "0x00000000000000000000000000000000000000a1";
const USDT_IDLE = "0x00000000000000000000000000000000000000b1";
const USDT_AAVE = "0x00000000000000000000000000000000000000b2";
const positions = [
  { id: USDC_AAVE, symbol: "USDC", mode: "aave", decimals: 6 },
  { id: USDT_IDLE, symbol: "USDT", mode: "idle", decimals: 6 },
  { id: USDT_AAVE, symbol: "USDT", mode: "aave", decimals: 6 },
];
/** Shares in 12 decimals, worth one token (6 decimals) each. */
const share = 10n ** 12n;
const usd = (n: number) => BigInt(n) * 10n ** 6n;
let leaf = 0n;
const note = (position: string, tokens: number) => ({
  asset: BigInt(position),
  value: BigInt(tokens) * share,
  leaf: ++leaf,
});
const balancesOf = (notes: ReturnType<typeof note>[]) =>
  Object.fromEntries(
    positions.map((p) => {
      const shares = notes
        .filter((n) => n.asset === BigInt(p.id))
        .reduce((sum, n) => sum + n.value, 0n);
      return [p.id, { shares, assets: shares / 10n ** 6n }];
    }),
  );

describe("each position's notes", () => {
  it("says which balances one action can't use all of, and how much it can", () => {
    const notes = [
      note(USDC_AAVE, 400),
      note(USDC_AAVE, 497),
      ...[300, 300, 200, 200, 100, 4].map((v) => note(USDT_IDLE, v)),
      note(USDT_AAVE, 4897),
    ];
    const rows = positionNotes(positions, notes, balancesOf(notes), new Set());
    // The one to combine first, then the largest balances.
    expect(rows.map((r) => [r.label, r.notes, r.combine])).toEqual([
      ["USDT · Idle", 6, true],
      ["USDT · Aave", 1, false],
      ["USDC · Aave", 2, false],
    ]);
    expect(rows[0].assets).toBe(usd(1104));
    // One action spends the two largest notes.
    expect(rows[0].oneAction).toBe(usd(600));
    expect(rows[2].oneAction).toBe(usd(897));
  });

  it("leaves out positions without notes", () => {
    const notes = [note(USDT_AAVE, 5)];
    expect(
      positionNotes(positions, notes, balancesOf(notes), new Set()).map(
        (r) => r.label,
      ),
    ).toEqual(["USDT · Aave"]);
  });

  it("two notes are always fine: one action uses both", () => {
    const notes = [note(USDT_IDLE, 1), note(USDT_IDLE, 999)];
    const [row] = positionNotes(positions, notes, balancesOf(notes), new Set());
    expect(row.combine).toBe(false);
    expect(row.oneAction).toBe(row.assets);
  });

  it("judges by the notes no open order holds, and counts those it does", () => {
    const notes = [
      note(USDT_IDLE, 100),
      note(USDT_IDLE, 50),
      note(USDT_IDLE, 25),
    ];
    const held = new Set([notes[0].leaf]);
    const [row] = positionNotes(positions, notes, balancesOf(notes), held);
    // The order's note can't go anyway; the other two fit one action.
    expect(row).toMatchObject({ notes: 2, held: 1, combine: false });
    expect(row.oneAction).toBe(usd(75));
    const four = [...notes, note(USDT_IDLE, 10)];
    expect(
      positionNotes(positions, four, balancesOf(four), held)[0],
    ).toMatchObject({ notes: 3, held: 1, combine: true });
  });

  it("lists each note's value in the asset, largest first, marking those an order holds", () => {
    const notes = [
      note(USDT_IDLE, 25),
      note(USDT_IDLE, 100),
      note(USDT_IDLE, 5),
      note(USDT_IDLE, 50),
    ];
    const held = new Set([notes[3].leaf]);
    const [row] = positionNotes(positions, notes, balancesOf(notes), held);
    expect(row.each).toEqual([
      { assets: usd(100), held: false },
      { assets: usd(50), held: true },
      { assets: usd(25), held: false },
      { assets: usd(5), held: false },
    ]);
    // At the share price: shares worth half as much are half the value.
    const balances = balancesOf(notes);
    const halved = {
      ...balances,
      [USDT_IDLE]: {
        shares: balances[USDT_IDLE].shares,
        assets: balances[USDT_IDLE].assets / 2n,
      },
    };
    expect(
      positionNotes(positions, notes, halved, held)[0].each.map(
        (n) => n.assets,
      ),
    ).toEqual([usd(50), usd(25), 12_500000n, 2_500000n]);
  });

  it("values notes at the position's share price", () => {
    const notes = [
      note(USDT_AAVE, 10),
      note(USDT_AAVE, 10),
      note(USDT_AAVE, 5),
    ];
    // The Aave position earned: its 25 shares are worth 30 USDT.
    const [row] = positionNotes(
      positions,
      notes,
      { [USDT_AAVE]: { shares: 25n * share, assets: usd(30) } },
      new Set(),
    );
    expect(row.assets).toBe(usd(30));
    expect(row.oneAction).toBe(usd(24));
  });
});

describe("a combine that stopped partway", () => {
  const job = (id: string, steps: number, deadline: bigint) => ({
    id,
    terms: { steps, deadline },
  });
  it("is shown while it can still finish, never when done or expired", () => {
    const jobs = [
      job("0xdone", 2, 1_000n),
      job("0xpartway", 3, 1_000n),
      job("0xexpired", 3, 500n),
      job("0xunread", 3, 1_000n),
    ];
    const progress = new Map([
      ["0xdone", 2],
      ["0xpartway", 2],
      ["0xexpired", 1],
    ]);
    const found = unfinishedCombines(
      jobs,
      progress,
      700n,
      new Map([["0xpartway", USDT_IDLE]]),
    );
    expect(found).toEqual([
      {
        id: "0xpartway",
        position: USDT_IDLE,
        done: 2,
        steps: 3,
        secondsLeft: 300n,
      },
    ]);
    expect(unfinishedText(found[0], "USDT · Idle")).toBe(
      "Combining USDT · Idle stopped partway: 2 of 3 steps done.",
    );
    expect(unfinishedWait(found[0])).toBe(
      "Other actions wait until it finishes, or for at most 5 more minutes.",
    );
  });
  it("names no id when this device doesn't know the position", () => {
    const [found] = unfinishedCombines(
      [job("0x5ea21b", 1, 1_000n)],
      new Map([["0x5ea21b", 0]]),
      999n,
      new Map(),
    );
    expect(unfinishedText(found)).toBe(
      "Combining your notes stopped partway: 0 of 1 step done.",
    );
    expect(unfinishedWait(found)).toBe(
      "Other actions wait until it finishes, or for at most 1 more minute.",
    );
  });
});

describe("what a combine does, in its review and result", () => {
  it("says how many notes become one, in how many steps", () => {
    const plan = { label: "USDT · Idle", before: 6, after: 1, payments: 0 };
    expect(collectionSummary({ ...plan, steps: 1 })).toBe(
      "Combines 6 USDT · Idle notes into 1, in 1 step.",
    );
    expect(collectionSummary({ ...plan, before: 9, steps: 2 })).toBe(
      "Combines 9 USDT · Idle notes into 1, in 2 steps.",
    );
    expect(combinedText("USDT · Idle", 1)).toBe("USDT · Idle: 1 note.");
  });
  it("collecting payments says so, and any notes it merges", () => {
    const plan = { label: "USDT · Aave", steps: 1 };
    expect(
      collectionSummary({ ...plan, before: 1, after: 1, payments: 1 }),
    ).toBe("Collects 1 received payment into your balance, in 1 step.");
    expect(
      collectionSummary({
        ...plan,
        before: 3,
        after: 1,
        payments: 2,
        steps: 2,
      }),
    ).toBe(
      "Collects 2 received payments and combines 3 USDT · Aave notes into 1, in 2 steps.",
    );
  });
});

describe("the steps that combine a position into one note", () => {
  it("merges eight at a time from the funding wallet", () => {
    expect(combineSteps(1, false)).toEqual([]);
    expect(combineSteps(2, false)).toEqual(["merge"]);
    expect(combineSteps(8, false)).toEqual(["merge"]);
    expect(combineSteps(9, false)).toEqual(["merge", "merge"]);
    expect(combineSteps(15, false)).toEqual(["merge", "merge"]);
  });
  it("relayed, keeps each fee note's change and joins the last two", () => {
    expect(combineSteps(1, true)).toEqual([]);
    expect(combineSteps(2, true)).toEqual(["pair"]);
    expect(combineSteps(3, true)).toEqual(["merge", "pair"]);
    expect(combineSteps(8, true)).toEqual(["merge", "pair"]);
    // 9 → 2 → 1; 16 → 9 → 2 → 1; 10 → 3 → 2 → 1.
    expect(combineSteps(9, true)).toEqual(["merge", "pair"]);
    expect(combineSteps(16, true)).toEqual(["merge", "merge", "pair"]);
    expect(combineSteps(10, true)).toEqual(["merge", "merge", "pair"]);
  });
});
