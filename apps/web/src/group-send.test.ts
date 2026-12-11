import { describe, expect, it } from "vitest";
import type { RelayBatchState } from "@seal-pool/sdk/stark";
import {
  fitMessage,
  GROUP_MAX,
  groupPlan,
  groupRowDone,
  groupTier,
  groupWindows,
  type GroupNote,
} from "./group-send";

const note = (cm: string, shares: bigint, index: number, committed = true) =>
  ({ cm, shares, index, committed }) satisfies GroupNote;
const queued = (count: number) =>
  ({ enabled: true, queue: { queued: count } }) as unknown as RelayBatchState;

describe("a group's own notes", () => {
  it("gives each row one or two notes of its own, for its amount and its slot's fee", () => {
    const notes = [
      note("a", 30n, 1),
      note("b", 12n, 2),
      note("c", 9n, 3),
      note("d", 4n, 4),
    ];
    // 10 + 1 fits b alone; 20 + 1 fits a; 11 + 1 needs c and d together.
    expect(groupPlan(notes, [10n, 20n, 11n], 1n)).toEqual({
      slots: [
        { row: 0, notes: ["b"], fresh: false },
        { row: 1, notes: ["a"], fresh: false },
        { row: 2, notes: ["c", "d"], fresh: false },
      ],
      unfit: [],
    });
  });

  it("leaves out rows the notes left can't hold, never sharing a note", () => {
    const notes = [note("a", 50n, 1), note("b", 5n, 2)];
    const plan = groupPlan(notes, [40n, 40n, 4n], 1n);
    expect(plan.slots.map((slot) => [slot.row, slot.notes])).toEqual([
      [0, ["a"]],
      [2, ["b"]],
    ]);
    expect(plan.unfit).toEqual([1]);
    expect(fitMessage(plan.slots.length, 3)).toBe(
      "2 of 3 fit: each send in a batch needs its own notes, and your free notes cover only these. Send the rest after these settle, when their change is free again.",
    );
  });

  it("spends notes a committed root holds first, and marks a slot that names the current root", () => {
    const notes = [note("new", 20n, 9, false), note("old", 20n, 3)];
    const plan = groupPlan(notes, [10n, 10n], 0n);
    expect(plan.slots).toEqual([
      { row: 0, notes: ["old"], fresh: false },
      { row: 1, notes: ["new"], fresh: true },
    ]);
    // Over the current root, a group waits an hour at most.
    expect(groupWindows([3600, 14400, 43200], plan.slots)).toEqual([3600]);
    expect(groupWindows([3600, 14400, 43200], plan.slots.slice(0, 1))).toEqual([
      3600, 14400, 43200,
    ]);
  });

  it("says nothing when every row fits, and when none does says so", () => {
    expect(fitMessage(4, 4)).toBeUndefined();
    expect(fitMessage(0, 2)).toMatch(/^None of these fit/);
  });
});

describe("the tier a group starts on", () => {
  const route = { tiers: [4, 8, 16] as const, defaultTier: 8 as const };
  it("is a batch of 4 for 4 or more payments while fewer than 4 others wait", () => {
    expect(groupTier({ ...route, count: 4, state: queued(0) })).toBe(4);
    expect(groupTier({ ...route, count: GROUP_MAX, state: queued(3) })).toBe(4);
  });
  it("is the relayer's default otherwise", () => {
    expect(groupTier({ ...route, count: 3, state: queued(0) })).toBe(8);
    expect(groupTier({ ...route, count: 6, state: queued(4) })).toBe(8);
    // Before the queue is read, or with the route off, or without a batch of 4.
    expect(groupTier({ ...route, count: 6, state: undefined })).toBe(8);
    expect(groupTier({ ...route, count: 6, state: { enabled: false } })).toBe(
      8,
    );
    expect(
      groupTier({ tiers: [8, 16], defaultTier: 8, count: 6, state: queued(0) }),
    ).toBe(8);
  });
});

describe("a row's progress", () => {
  it("is over once queued, sent, failed or left out", () => {
    expect(groupRowDone({ state: "waiting" })).toBe(false);
    expect(groupRowDone({ state: "sending" })).toBe(false);
    expect(groupRowDone({ state: "queued", deadline: 1 })).toBe(true);
    expect(groupRowDone({ state: "sent" })).toBe(true);
    expect(groupRowDone({ state: "failed", error: "x" })).toBe(true);
    expect(groupRowDone({ state: "unfit" })).toBe(true);
  });
});
