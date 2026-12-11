import { describe, expect, it } from "vitest";
import {
  amountWarnings,
  roundAmount,
  stillNeeded,
  withdrawGuidance,
  type PoolEvent,
} from "./shield-guidance";

const HOUR = 3_600_000;
const now = 1_800_000_000_000;
const deposit = (
  index: number,
  hoursAgo: number,
  amount = 1000,
  extra: Partial<PoolEvent> = {},
): PoolEvent => ({
  id: `d${index}`,
  kind: "deposit",
  symbol: "USDC",
  amount,
  time: now - hoursAgo * HOUR,
  ...extra,
});

describe("withdraw timing", () => {
  it("says to wait right after your deposit", () => {
    const events = [deposit(0, 0.2, 1234.56, { mine: true }), deposit(1, 0.1)];
    const guidance = withdrawGuidance({
      events,
      symbol: "USDC",
      balance: 1234.56,
      now,
    });
    expect(guidance.timing).toBe("wait");
    expect(guidance.from).toBe("deposit");
    expect(guidance.notes).toBe(1);
    expect(guidance.needNotes).toBe(19);
  });

  it("is good once enough others deposited and a day has passed", () => {
    const events = [
      deposit(0, 30, 500, { mine: true }),
      ...Array.from({ length: 22 }, (_, i) => deposit(i + 1, 29 - i)),
    ];
    const guidance = withdrawGuidance({
      events,
      symbol: "USDC",
      balance: 500,
      now,
    });
    expect(guidance.timing).toBe("good");
    expect(guidance.notes).toBe(22);
    expect(guidance.needNotes).toBe(0);
    expect(guidance.needHours).toBe(0);
  });

  it("counts only the same asset and only other people's deposits", () => {
    const events = [
      deposit(0, 30, 500, { mine: true }),
      deposit(1, 20, 500, { mine: true }),
      deposit(2, 10, 1000, { symbol: "USDT" }),
      deposit(3, 5),
    ];
    expect(
      withdrawGuidance({ events, symbol: "USDC", balance: 500, now }).notes,
    ).toBe(1);
  });

  it("suggests a common round amount within your balance", () => {
    const events = [
      deposit(1, 5, 1000),
      deposit(2, 4, 1000),
      deposit(3, 3, 500),
      deposit(4, 2, 500),
      deposit(5, 1, 5000),
      deposit(6, 1, 5000),
    ];
    const guidance = withdrawGuidance({
      events,
      symbol: "USDC",
      balance: 1800,
      now,
    });
    expect(guidance.commonAmounts).toEqual([5000, 1000, 500]);
    expect(guidance.suggested).toBe(1000);
    expect(
      withdrawGuidance({ events, symbol: "USDC", balance: 300, now }).suggested,
    ).toBe(300);
  });
});

describe("without a deposit of yours", () => {
  const action = (index: number, hoursAgo: number): PoolEvent => ({
    id: `a${index}`,
    transaction: `t${index}`,
    kind: "action",
    time: now - hoursAgo * HOUR,
  });
  // A day of activity: a private action every hour, the last half an hour ago.
  const day = Array.from({ length: 23 }, (_, i) => action(i, i + 0.5));

  it("counts from when the funds reached you: a payment received 4.5 hours ago", () => {
    const guidance = withdrawGuidance({
      events: [...day, deposit(90, 2)],
      symbol: "USDC",
      balance: 1000,
      now,
      arrival: "t4",
    });
    expect(guidance.from).toBe("arrival");
    // Four actions and a USDC deposit came after it, not the payment itself.
    expect(guidance.notes).toBe(5);
    expect(guidance.hours).toBeCloseTo(4.5);
    expect(guidance.timing).toBe("soon");
    expect(guidance.needNotes).toBe(15);
    expect(guidance.needHours).toBe(20);
  });

  it("reads a relayer's batch as one transaction", () => {
    const batch: PoolEvent[] = [0, 1].map((n) => ({
      id: `b:${n}`,
      transaction: "b",
      kind: "action",
      time: now - 30 * HOUR,
    }));
    const guidance = withdrawGuidance({
      events: [...batch, ...day],
      symbol: "USDC",
      balance: 1000,
      now,
      arrival: "b",
    });
    expect(guidance.from).toBe("arrival");
    expect(guidance.notes).toBe(23);
    expect(guidance.timing).toBe("good");
  });

  it("prefers your own deposit over a later note", () => {
    const guidance = withdrawGuidance({
      events: [deposit(0, 30, 500, { mine: true }), ...day],
      symbol: "USDC",
      balance: 500,
      now,
      arrival: "t4",
    });
    expect(guidance.from).toBe("deposit");
    expect(guidance.notes).toBe(23);
  });

  it("goes by the pool's last 24 hours when neither is known, and says so", () => {
    for (const arrival of [undefined, "not in the logs read"]) {
      const guidance = withdrawGuidance({
        events: [...day, deposit(90, 2), deposit(91, 30)],
        symbol: "USDC",
        balance: 1000,
        now,
        arrival,
      });
      expect(guidance.from).toBe("pool");
      expect(guidance.notes).toBe(24);
      expect(guidance.notes).toBe(guidance.recentNotes);
      expect(guidance.hours).toBeUndefined();
      expect(guidance.timing).toBe("good");
      expect(guidance.needHours).toBe(0);
    }
    const quiet = withdrawGuidance({
      events: day.slice(0, 3),
      symbol: "USDC",
      balance: 1000,
      now,
    });
    expect([quiet.from, quiet.notes, quiet.timing]).toEqual([
      "pool",
      3,
      "wait",
    ]);
  });

  it("never calls it good while either measure falls short", () => {
    for (let notes = 0; notes <= 25; notes += 5)
      for (const hoursAgo of [0.5, 2, 12, 23.9, 24, 30]) {
        const events = [
          action(100, hoursAgo),
          ...Array.from({ length: notes }, (_, i) =>
            action(i, (hoursAgo * (i + 0.5)) / (notes + 1)),
          ),
        ];
        const guidance = withdrawGuidance({
          events,
          symbol: "USDC",
          balance: 1,
          now,
          arrival: "t100",
        });
        expect(guidance.notes).toBe(notes);
        expect(guidance.timing === "good").toBe(notes >= 20 && hoursAgo >= 24);
        expect(guidance.needNotes === 0 && guidance.needHours === 0).toBe(
          guidance.timing === "good",
        );
      }
  });
});

describe("what is still needed", () => {
  it("names only what falls short, in plain words", () => {
    expect(stillNeeded({ needNotes: 13, needHours: 20 })).toBe(
      "13 more notes and 20 more hours",
    );
    expect(stillNeeded({ needNotes: 0, needHours: 1 })).toBe("1 more hour");
    expect(stillNeeded({ needNotes: 1, needHours: 0 })).toBe("1 more note");
  });
});

describe("what counts as cover", () => {
  it("counts hidden-asset actions and same-asset deposits, not other assets", () => {
    const events: PoolEvent[] = [
      deposit(0, 30, 500, { mine: true }),
      { id: "a1", kind: "action", time: now - 2 * HOUR },
      deposit(1, 2, 1, { symbol: "WETH" }),
      { id: "a2", kind: "action", time: now - HOUR },
      // An intent fill that credited WETH: public asset, so not USDC cover.
      { id: "a3", kind: "action", symbol: "WETH", time: now - HOUR },
      {
        id: "w1",
        kind: "withdraw",
        symbol: "USDC",
        amount: 100,
        time: now - HOUR,
      },
    ];
    expect(
      withdrawGuidance({ events, symbol: "USDC", balance: 500, now }).notes,
    ).toBe(2);
  });
});

describe("amount warnings", () => {
  const events = [deposit(0, 10, 1234.56, { mine: true })];
  it("flags your own deposit amount and unusual figures", () => {
    expect(amountWarnings(1234.56, { events, symbol: "USDC" })).toHaveLength(2);
    expect(amountWarnings(1000, { events, symbol: "USDC" })).toEqual([]);
    expect(amountWarnings(1257, { events, symbol: "USDC" })).toEqual([
      "Unusual amounts stand out. Round amounts blend in.",
    ]);
  });
  it("rounds to two significant figures", () => {
    expect(roundAmount(1234.5)).toBe(1200);
    expect(roundAmount(0.0789)).toBeCloseTo(0.078);
    expect(roundAmount(0)).toBe(0);
  });
});
