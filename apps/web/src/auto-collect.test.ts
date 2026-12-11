import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AUTO_COLLECT_FEE_MULTIPLE,
  COLLECT_WAIT_MS,
  LATE_WAIT_MS,
  MAX_RETRY_MS,
  admitPayment,
  autoCollectEnabled,
  collectFailed,
  cryptoUnit,
  dueCollection,
  minutesUntil,
  planCollections,
  randomWait,
  readSchedule,
  retryWait,
  setAutoCollectEnabled,
  unplanned,
  worthCollecting,
  type CollectSchedule,
} from "./auto-collect";
import {
  AutoCollector,
  PaymentTooSmall,
  collectWaits,
  type CollectorHost,
  type PendingPayment,
} from "./use-auto-collect";
import { ProofOutOfMemory } from "./stark-prover";
import { decryptVault, encryptVault, newVault } from "./storage";
import { vaultKeysFromPhrase } from "./account-root";
import { importVaultKey } from "./account-file";

const MINUTE = 60_000;
const nf = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const A = nf(1);
const B = nf(2);
const C = nf(3);

describe("the random wait", () => {
  it("is drawn uniformly from 2 to 20 minutes, bounds included", () => {
    expect(randomWait(COLLECT_WAIT_MS, () => 0)).toBe(2 * MINUTE);
    expect(randomWait(COLLECT_WAIT_MS, () => 1 - 2 ** -53)).toBe(20 * MINUTE);
    expect(randomWait(LATE_WAIT_MS, () => 0)).toBe(MINUTE);
    expect(randomWait(LATE_WAIT_MS, () => 1 - 2 ** -53)).toBe(5 * MINUTE);
  });

  it("comes from the browser's cryptographic randomness, spread over the whole range", () => {
    const spy = vi.spyOn(crypto, "getRandomValues");
    const draws = Array.from({ length: 4000 }, () =>
      randomWait(COLLECT_WAIT_MS),
    );
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
    for (const wait of draws) {
      expect(wait).toBeGreaterThanOrEqual(2 * MINUTE);
      expect(wait).toBeLessThanOrEqual(20 * MINUTE);
      expect(Number.isInteger(wait)).toBe(true);
    }
    // Each sixth of the range gets about a sixth of the draws.
    const buckets = Array(6).fill(0);
    for (const wait of draws)
      buckets[
        Math.min(5, Math.floor(((wait - 2 * MINUTE) / (18 * MINUTE)) * 6))
      ]++;
    for (const count of buckets) {
      expect(count).toBeGreaterThan(500);
      expect(count).toBeLessThan(840);
    }
  });

  it("draws units in [0, 1)", () => {
    for (let i = 0; i < 1000; i++) {
      const unit = cryptoUnit();
      expect(unit).toBeGreaterThanOrEqual(0);
      expect(unit).toBeLessThan(1);
    }
  });
});

describe("the 25-fee threshold", () => {
  it("collects a payment worth 25 claim fees or more, and leaves a smaller one to the owner", () => {
    expect(AUTO_COLLECT_FEE_MULTIPLE).toBe(25n);
    expect(worthCollecting(2500n, 100n)).toBe(true);
    expect(worthCollecting(2499n, 100n)).toBe(false);
    expect(worthCollecting(1n, 0n)).toBe(true);
    const now = 1_000_000;
    expect(
      admitPayment({}, A, 2500n, 100n, now, COLLECT_WAIT_MS, () => 0),
    ).toEqual({
      [A]: { due: now + 2 * MINUTE },
    });
    expect(admitPayment({}, A, 2499n, 100n, now)).toEqual({
      [A]: { due: 0, manual: "small" },
    });
  });

  it("never plans a payment twice", () => {
    const first = admitPayment({}, A, 2500n, 1n, 5, COLLECT_WAIT_MS, () => 0);
    expect(
      admitPayment(first, A, 2500n, 1n, 99_999, COLLECT_WAIT_MS, () => 0.5),
    ).toBe(first);
  });
});

describe("the schedule", () => {
  it("drops payments collected elsewhere or taken back by their sender", () => {
    const { schedule, changed } = planCollections(
      { [A]: { due: 10 }, [B]: { due: 20 } },
      [B],
      0,
    );
    expect(changed).toBe(true);
    expect(schedule).toEqual({ [B]: { due: 20 } });
  });

  it("keeps each wait across reloads, and redraws only those that ran out while SEAL was closed", () => {
    const now = 100 * MINUTE;
    const saved: CollectSchedule = {
      [A]: { due: now - 30 * MINUTE },
      [B]: { due: now + 7 * MINUTE },
      [C]: { due: 0, manual: "small" },
    };
    // A sync while open changes nothing.
    expect(planCollections(saved, [A, B, C], now).changed).toBe(false);
    // On opening, the late one gets a fresh 1 to 5 minutes: never claimed the moment SEAL opens.
    const opened = planCollections(
      saved,
      [A, B, C],
      now,
      { opened: true },
      () => 0.5,
    ).schedule;
    expect(opened[A].due).toBe(now + randomWait(LATE_WAIT_MS, () => 0.5));
    expect(opened[A].due - now).toBeGreaterThanOrEqual(MINUTE);
    expect(opened[A].due - now).toBeLessThanOrEqual(5 * MINUTE);
    expect(opened[B]).toEqual(saved[B]);
    expect(opened[C]).toEqual(saved[C]);
    expect(unplanned(opened, [A, B, C, nf(4)])).toEqual([nf(4)]);
  });

  it("names one payment at a time: the earliest due, never one left to the owner", () => {
    const schedule: CollectSchedule = {
      [A]: { due: 50 },
      [B]: { due: 30 },
      [C]: { due: 0, manual: "failed" },
    };
    expect(dueCollection(schedule, [A, B, C], 40)).toBe(B);
    expect(dueCollection(schedule, [A, C], 40)).toBeUndefined();
    expect(dueCollection(schedule, [A, B, C], 60)).toBe(B);
    expect(dueCollection(schedule, [A, C], 60)).toBe(A);
  });

  it("tries a failed claim again after a growing wait, and leaves memory failures to the owner", () => {
    const schedule: CollectSchedule = { [A]: { due: 1 } };
    const once = collectFailed(schedule, A, 1000, "retry", () => 0);
    expect(once[A]).toEqual({ due: 1000 + MINUTE, tries: 1 });
    const twice = collectFailed(once, A, 2000, "retry", () => 0);
    expect(twice[A]).toEqual({ due: 2000 + 2 * MINUTE, tries: 2 });
    expect(retryWait(20, () => 0)).toBe(MAX_RETRY_MS);
    expect(collectFailed(schedule, A, 5, "failed")[A]).toEqual({
      due: 0,
      manual: "failed",
    });
    expect(collectFailed(schedule, A, 5, "small")[A]).toEqual({
      due: 0,
      manual: "small",
    });
    expect(collectFailed(schedule, A, 5, "gone")).toEqual({});
  });

  it("reads a saved schedule, dropping what doesn't hold together", () => {
    expect(
      readSchedule({
        [A]: { due: 5, tries: 2 },
        [B]: { due: 0, manual: "small", extra: 1 },
        "0x12": { due: 1 },
        [C]: { due: "soon" },
      }),
    ).toEqual({ [A]: { due: 5, tries: 2 }, [B]: { due: 0, manual: "small" } });
    expect(readSchedule([1])).toEqual({});
  });

  it("is saved in the device vault and opened again", async () => {
    const { root, keys } = await vaultKeysFromPhrase(
      `${"abandon ".repeat(23)}art`,
    );
    const key = await importVaultKey(new Uint8Array(root.vaultKey));
    const vault = newVault(keys);
    vault.autoCollect = { [A]: { due: 123 }, [B]: { due: 0, manual: "small" } };
    const opened = await decryptVault(await encryptVault(vault, key), key);
    expect(opened.autoCollect).toEqual(vault.autoCollect);
  });

  it("says how long is left in whole minutes", () => {
    expect(minutesUntil(10 * MINUTE, 0)).toBe(10);
    expect(minutesUntil(10, 0)).toBe(1);
    expect(minutesUntil(0, 50)).toBe(1);
  });
});

describe("the setting", () => {
  beforeEach(() => {
    const items = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => items.get(k) ?? null,
      setItem: (k: string, v: string) => void items.set(k, v),
      removeItem: (k: string) => void items.delete(k),
    });
    vi.stubGlobal("window", new EventTarget());
  });
  afterEach(() => vi.unstubAllGlobals());
  it("is on by default and turns off on this device", () => {
    localStorage.removeItem("seal:auto-collect");
    expect(autoCollectEnabled()).toBe(true);
    setAutoCollectEnabled(false);
    expect(autoCollectEnabled()).toBe(false);
    setAutoCollectEnabled(true);
    expect(autoCollectEnabled()).toBe(true);
  });

  it("uses the real waits unless a test build or the dev server shortens them", () => {
    localStorage.removeItem("seal:test:auto-collect-wait");
    expect(collectWaits()).toEqual({
      wait: COLLECT_WAIT_MS,
      late: LATE_WAIT_MS,
    });
    localStorage.setItem("seal:test:auto-collect-wait", "1000-2000");
    // Vitest runs as the dev server does.
    expect(collectWaits().wait).toEqual({ min: 1000, max: 2000 });
    localStorage.removeItem("seal:test:auto-collect-wait");
  });
});

/** A host whose clock, payments and relayer the test sets. */
function host(start: Partial<CollectorHost> = {}) {
  const state = {
    now: 0,
    schedule: {} as CollectSchedule,
    pending: [] as PendingPayment[],
    ready: true,
    fee: 1n,
    claims: [] as string[],
    collect: async (p: PendingPayment): Promise<string | undefined> => {
      state.claims.push(p.nf);
      state.pending = state.pending.filter((q) => q.nf !== p.nf);
      return `0x${"aa".repeat(32)}`;
    },
    still: true,
  };
  const h: CollectorHost = {
    read: () => state.schedule,
    write: (s) => {
      state.schedule = s;
    },
    pending: () => state.pending,
    enabled: () => true,
    ready: () => state.ready,
    quote: async () => state.fee,
    collect: (p) => state.collect(p),
    stillPending: async () => state.still,
    waits: () => ({ wait: COLLECT_WAIT_MS, late: LATE_WAIT_MS }),
    now: () => state.now,
    changed: () => {},
    ...start,
  };
  return { state, collector: new AutoCollector(h) };
}

describe("the collector", () => {
  it("schedules each new payment, then claims each on its own when due, one per claim", async () => {
    const { state, collector } = host();
    state.pending = [
      { nf: A, value: 1000n },
      { nf: B, value: 1000n },
    ];
    await collector.plan();
    expect(Object.keys(state.schedule).sort()).toEqual([A, B]);
    for (const plan of Object.values(state.schedule)) {
      expect(plan.due).toBeGreaterThanOrEqual(2 * MINUTE);
      expect(plan.due).toBeLessThanOrEqual(20 * MINUTE);
    }
    // Not due yet.
    expect(collector.tick()).toBeUndefined();
    state.now = 21 * MINUTE;
    await collector.tick();
    expect(state.claims).toHaveLength(1);
    await collector.tick();
    // Two claims, each spending one payment: never both in one transaction.
    expect(state.claims.sort()).toEqual([A, B].sort());
    expect(state.schedule).toEqual({});
  });

  it("waits while another proof runs or a review is open, and never runs two claims at once", async () => {
    let release!: () => void;
    const { state, collector } = host();
    state.collect = async (p) => {
      state.claims.push(p.nf);
      await new Promise<void>((resolve) => (release = resolve));
      state.pending = state.pending.filter((q) => q.nf !== p.nf);
      return undefined;
    };
    state.pending = [
      { nf: A, value: 1000n },
      { nf: B, value: 1000n },
    ];
    state.schedule = { [A]: { due: 0 }, [B]: { due: 0 } };
    state.ready = false;
    expect(collector.tick()).toBeUndefined();
    expect(state.claims).toEqual([]);
    state.ready = true;
    const first = collector.tick();
    expect(first).toBeDefined();
    await vi.waitFor(() => expect(state.claims).toHaveLength(1));
    // A second tick while the first claim runs starts nothing.
    expect(collector.tick()).toBeUndefined();
    let idle = false;
    void collector.idle().then(() => (idle = true));
    await Promise.resolve();
    expect(idle).toBe(false);
    release();
    await first;
    await vi.waitFor(() => expect(idle).toBe(true));
    expect(collector.running).toBeUndefined();
    expect(state.claims).toHaveLength(1);
  });

  it("leaves a payment below 25 fees to the owner, when scheduled and when due", async () => {
    const { state, collector } = host();
    state.fee = 100n;
    state.pending = [
      { nf: A, value: 2499n },
      { nf: B, value: 2500n },
    ];
    await collector.plan();
    expect(state.schedule[A]).toEqual({ due: 0, manual: "small" });
    expect(state.schedule[B].manual).toBeUndefined();
    // The fee rose since: checked again when it is due.
    state.fee = 101n;
    state.now = 21 * MINUTE;
    await collector.tick();
    expect(state.claims).toEqual([]);
    expect(state.schedule[B]).toEqual({ due: 0, manual: "small" });
    expect(collector.tick()).toBeUndefined();
  });

  it("plans a payment later when no quote is available", async () => {
    const { state, collector } = host({
      quote: async () => {
        throw new Error("relayer down");
      },
    });
    state.pending = [{ nf: A, value: 1000n }];
    await collector.plan();
    expect(state.schedule).toEqual({});
  });

  it("tries again after a relayer failure, and leaves an out-of-memory proof to the owner", async () => {
    const { state, collector } = host();
    state.pending = [
      { nf: A, value: 1000n },
      { nf: B, value: 1000n },
    ];
    state.schedule = { [A]: { due: 0 }, [B]: { due: 5 } };
    state.now = 10;
    state.collect = async () => {
      throw new Error("Relayer: 503");
    };
    await collector.tick();
    expect(state.schedule[A].tries).toBe(1);
    expect(state.schedule[A].due).toBeGreaterThanOrEqual(10 + MINUTE);
    state.collect = async () => {
      throw new ProofOutOfMemory("out of memory");
    };
    await collector.tick();
    expect(state.schedule[B]).toEqual({ due: 0, manual: "failed" });
  });

  it("lets go of a payment its sender took back first", async () => {
    const gone = vi.fn();
    const { state, collector } = host({ gone });
    state.pending = [{ nf: A, value: 1000n }];
    state.schedule = { [A]: { due: 0 } };
    state.collect = async () => {
      throw new Error("This payment is already claimed or reclaimed");
    };
    state.still = false;
    await collector.tick();
    expect(state.schedule).toEqual({});
    expect(gone).toHaveBeenCalledOnce();
  });

  it("redraws a wait that ran out while SEAL was closed, instead of claiming on open", async () => {
    const { state, collector } = host();
    state.pending = [{ nf: A, value: 1000n }];
    state.schedule = { [A]: { due: 1 } };
    state.now = 60 * MINUTE;
    await collector.plan();
    expect(state.schedule[A].due).toBeGreaterThanOrEqual(61 * MINUTE);
    expect(state.schedule[A].due).toBeLessThanOrEqual(65 * MINUTE);
    expect(collector.tick()).toBeUndefined();
    expect(PaymentTooSmall).toBeDefined();
  });
});
