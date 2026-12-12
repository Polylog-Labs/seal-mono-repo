import { decodePoolLog, SEAL_POOL } from "@seal-pool/sdk/stark";
import { describe, expect, it } from "vitest";
import { ZeroHash, type Log } from "ethers";
import {
  balanceSync,
  overviewStatus,
  poolNotes,
  lastDepositOf,
  privacyHint,
  sinceLastDeposit,
  timeInPool,
} from "./overview-status";

const tx = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const leaf = (index: number, hash: string) =>
  decodePoolLog({
    ...SEAL_POOL.encodeEventLog("Deposit", [
      1,
      tx(index),
      index,
      1,
      1,
      ZeroHash,
    ]),
    transactionHash: hash,
  } as unknown as Log)!;
const transact = (index: number, hash: string) =>
  decodePoolLog({
    ...SEAL_POOL.encodeEventLog("Transact", [
      tx(100),
      tx(101),
      tx(102),
      tx(103),
      tx(104),
      index,
      ZeroHash,
      ZeroHash,
    ]),
    transactionHash: hash,
  } as unknown as Log)!;
const HOUR = 3_600_000;

describe("poolNotes", () => {
  it("is unknown without any leaf", () => {
    expect(poolNotes([])).toBeUndefined();
  });

  it("counts from the append index even when older logs were dropped", () => {
    expect(poolNotes([leaf(9, tx(2)), transact(10, tx(3))])).toEqual({
      total: 13,
    });
  });

  it("counts the notes after a transaction's own notes", () => {
    const logs = [
      leaf(0, tx(1)),
      leaf(1, tx(2)),
      leaf(2, tx(2)),
      leaf(3, tx(3)),
      leaf(4, tx(4)),
    ];
    expect(poolNotes(logs, tx(2).toUpperCase().replace("0X", "0x"))).toEqual({
      total: 5,
      since: 2,
    });
    expect(poolNotes(logs, tx(4))).toEqual({ total: 5, since: 0 });
  });

  it("reads each append as one action's notes in tree order", () => {
    const logs = [
      transact(0, tx(1)),
      leaf(3, tx(2)),
      leaf(4, tx(2)),
      leaf(5, tx(3)),
    ];
    expect(poolNotes(logs)).toEqual({ total: 6 });
    // After tx 1's own notes: tx 2's two and tx 3's one.
    expect(poolNotes(logs, tx(1))).toEqual({ total: 6, since: 3 });
    expect(poolNotes(logs, tx(3))).toEqual({ total: 6, since: 0 });
    // A dropped first append still leaves the size exact.
    expect(poolNotes(logs.slice(1))).toEqual({ total: 6 });
  });

  it("leaves the count unknown when the transaction isn't among the logs", () => {
    expect(poolNotes([leaf(0, tx(1))], tx(9))).toEqual({ total: 1 });
  });

  it("ignores other pool events", () => {
    const { topics, data } = SEAL_POOL.encodeEventLog("RootCommitted", [
      ZeroHash,
      1,
    ]);
    const other = decodePoolLog({
      topics,
      data,
      transactionHash: tx(5),
    } as unknown as Log)!;
    expect(poolNotes([leaf(0, tx(1)), other], tx(1))).toEqual({
      total: 1,
      since: 0,
    });
  });
});

describe("privacyHint", () => {
  it("is good after enough notes and hours", () => {
    expect(privacyHint(20, 0, 24 * HOUR)).toEqual({
      good: true,
      needNotes: 0,
      needHours: 0,
    });
  });

  it("says what is still missing", () => {
    expect(privacyHint(5, 0, 20.5 * HOUR)).toEqual({
      good: false,
      needNotes: 15,
      needHours: 4,
    });
    expect(privacyHint(40, 0, 2 * HOUR)).toMatchObject({
      good: false,
      needNotes: 0,
      needHours: 22,
    });
  });
});

describe("timeInPool", () => {
  it("reads naturally", () => {
    expect(timeInPool(0, 10 * 60_000)).toBe("under an hour");
    expect(timeInPool(0, HOUR)).toBe("1 hour");
    expect(timeInPool(0, 47 * HOUR)).toBe("47 hours");
    expect(timeInPool(0, 24 * 23 * HOUR + 5 * HOUR)).toBe("23 days");
  });
});

describe("sinceLastDeposit", () => {
  const NOW = Date.UTC(2026, 10, 28, 12);
  const deposit = (hoursAgo: number) => ({
    kind: "deposit",
    timestamp: NOW - hoursAgo * HOUR,
  });
  it("counts hours, then days from 48 hours", () => {
    expect(sinceLastDeposit([deposit(0.25)], NOW)).toBe("Under an hour");
    expect(sinceLastDeposit([deposit(1)], NOW)).toBe("1 hour");
    expect(sinceLastDeposit([deposit(44)], NOW)).toBe("44 hours");
    expect(sinceLastDeposit([deposit(47.9)], NOW)).toBe("47 hours");
    expect(sinceLastDeposit([deposit(48)], NOW)).toBe("2 days");
    expect(sinceLastDeposit([deposit(24 * 9 + 23)], NOW)).toBe("9 days");
  });
  it("says so with no deposits yet", () => {
    expect(sinceLastDeposit(undefined, NOW)).toBe("No deposits yet");
    expect(sinceLastDeposit([], NOW)).toBe("No deposits yet");
    // Other actions are not deposits.
    expect(
      sinceLastDeposit(
        [
          { kind: "withdraw", timestamp: NOW - HOUR },
          { kind: "transfer", timestamp: NOW - 3 * HOUR },
        ],
        NOW,
      ),
    ).toBe("No deposits yet");
  });
  it("counts from the most recent of several deposits, in any order", () => {
    const activity = [
      deposit(24 * 30),
      { kind: "swap", timestamp: NOW - HOUR },
      deposit(5),
      deposit(24 * 3),
    ];
    expect(sinceLastDeposit(activity, NOW)).toBe("5 hours");
    expect(lastDepositOf(activity)).toBe(activity[2]);
    expect(sinceLastDeposit([...activity].reverse(), NOW)).toBe("5 hours");
  });
});

describe("overviewStatus", () => {
  const base = {
    locked: false,
    open: true,
    synced: true,
    syncing: false,
    incoming: 0,
    update: undefined,
    empty: false,
  };
  const update = { id: "news", title: "News.", body: "Body." };

  it("asks to unlock a saved, locked account", () => {
    expect(overviewStatus({ ...base, locked: true, open: false })).toEqual({
      kind: "locked",
    });
  });

  it("invites a new visitor when no account is saved", () => {
    expect(overviewStatus({ ...base, open: false })).toEqual({
      kind: "welcome",
    });
  });

  it("waits for balances before anything else", () => {
    expect(
      overviewStatus({ ...base, synced: false, syncing: true, incoming: 2 }),
    ).toEqual({ kind: "syncing" });
    expect(overviewStatus({ ...base, synced: false })).toEqual({
      kind: "retry",
    });
  });

  it("puts a payment to collect before news, and news before the rest", () => {
    expect(overviewStatus({ ...base, incoming: 2, update })).toEqual({
      kind: "collect",
      count: 2,
    });
    expect(overviewStatus({ ...base, update, empty: true })).toEqual({
      kind: "update",
      update,
    });
  });

  it("invites a first deposit, then shows the account's privacy", () => {
    expect(overviewStatus({ ...base, empty: true })).toEqual({
      kind: "start",
    });
    expect(overviewStatus(base)).toEqual({ kind: "privacy" });
  });
});

describe("balanceSync", () => {
  const open = { open: true, syncing: false, shown: true, syncedAt: 1 };

  it("pulses while the open account syncs, with or without saved figures on screen", () => {
    expect(balanceSync({ ...open, syncing: true, syncedAt: 0 })).toBe(
      "syncing",
    );
    expect(
      balanceSync({ ...open, syncing: true, shown: false, syncedAt: 0 }),
    ).toBe("syncing");
  });

  it("holds steady once a sync has confirmed the balances", () => {
    expect(balanceSync(open)).toBe("synced");
  });

  it("marks saved figures no sync has confirmed", () => {
    expect(balanceSync({ ...open, syncedAt: 0 })).toBe("saved");
  });

  it("shows nothing without an open account, or with nothing on screen", () => {
    expect(balanceSync({ ...open, open: false, syncing: true })).toBe("none");
    expect(balanceSync({ ...open, shown: false, syncedAt: 0 })).toBe("none");
  });

  it("leaves a failed first sync to the status card's retry", () => {
    const failed = { open: true, syncing: false, shown: false, syncedAt: 0 };
    expect(balanceSync(failed)).toBe("none");
    expect(
      overviewStatus({
        locked: false,
        open: true,
        synced: failed.shown,
        syncing: failed.syncing,
        incoming: 0,
        empty: false,
      }),
    ).toEqual({ kind: "retry" });
  });
});
