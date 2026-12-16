import { expect, it, vi } from "vitest";
import {
  REVIEW_SYNC_FRESH_MS,
  REVIEW_SYNC_REUSE_MS,
  notesSignature,
  optionalBatchQuote,
  reviewSyncPlan,
} from "./review-sync";

const now = 1_800_000_000_000;

it("an order synced a moment ago reviews at once and syncs beside its review", () => {
  expect(reviewSyncPlan({ syncedAt: now - 20_000, now, order: true })).toBe(
    "beside",
  );
  expect(
    reviewSyncPlan({
      syncedAt: now - REVIEW_SYNC_FRESH_MS + 1,
      now,
      order: true,
    }),
  ).toBe("beside");
  // The sync it just waited for is its own: no second one.
  expect(
    reviewSyncPlan({
      syncedAt: now - REVIEW_SYNC_REUSE_MS + 1,
      now,
      order: true,
    }),
  ).toBe("reuse");
});

it("syncs before the review when the last sync is old, missing, or the review isn't an order's", () => {
  expect(
    reviewSyncPlan({ syncedAt: now - REVIEW_SYNC_FRESH_MS, now, order: true }),
  ).toBe("before");
  expect(reviewSyncPlan({ now, order: true })).toBe("before");
  expect(reviewSyncPlan({ syncedAt: 0, now, order: true })).toBe("before");
  // A clock that moved back is not trusted.
  expect(reviewSyncPlan({ syncedAt: now + 1_000, now, order: true })).toBe(
    "before",
  );
  // Withdrawals, payments, deposits and conversions keep their sync first.
  expect(reviewSyncPlan({ syncedAt: now - 1_000, now, order: false })).toBe(
    "before",
  );
});

it("a review's notes signature changes with the balance or the notes it would spend", () => {
  const read = {
    available: 1_000n,
    plan: { leaves: [11n, 12n], held: 1_000n },
  };
  const same = notesSignature(read);
  expect(
    notesSignature({
      available: 1_000n,
      plan: { leaves: [11n, 12n], held: 1_000n },
    }),
  ).toBe(same);
  for (const changed of [
    { ...read, available: 999n },
    { ...read, plan: { ...read.plan, leaves: [11n] } },
    { ...read, plan: { ...read.plan, leaves: [12n, 11n] } },
    { ...read, plan: { ...read.plan, held: 900n } },
    { ...read, plan: { ...read.plan, resplit: true } },
    { ...read, plan: { ...read.plan, route: "wallet" } },
    { available: 1_000n },
  ])
    expect(notesSignature(changed)).not.toBe(same);
});

it("includes an available batch comparison without holding a ready direct fee open", async () => {
  const batch = { tier: "standard", fee: 2n };
  expect(await optionalBatchQuote(Promise.resolve(batch))).toBe(batch);
  expect(
    await optionalBatchQuote(Promise.reject(new Error("offline"))),
  ).toBeUndefined();
  const stop = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(stop.signal);
  try {
    let finish!: (value: typeof batch) => void;
    const delayed = new Promise<typeof batch>((resolve) => (finish = resolve));
    const result = optionalBatchQuote(delayed);
    expect(timeout).toHaveBeenCalledWith(900);
    stop.abort();
    await expect(result).resolves.toBeUndefined();
    finish(batch);
    await expect(result).resolves.toBeUndefined();
  } finally {
    timeout.mockRestore();
  }
});
