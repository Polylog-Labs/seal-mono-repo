import { expect, it, vi } from "vitest";
import type { IntentRequest, PreparedIntent } from "@seal-pool/sdk";
import {
  OptimisticProofs,
  PUBLISH_MARGIN_MS,
  intentRequestKey,
  speculationAllowed,
  speculationFresh,
} from "./optimistic-proof";

const request: IntentRequest = {
  sellPosition: `0x${"11".repeat(20)}`,
  buyPosition: `0x${"22".repeat(20)}`,
  sellShares: 2_000_000_000n,
  startAmount: 990n,
  endAmount: 980n,
  auctionStart: 1_020n,
  auctionEnd: 1_080n,
  expiresAt: 1_320n,
  notes: ["0x" + "07".repeat(32)],
};
const prepared = (r: IntentRequest) => ({ request: r }) as PreparedIntent;
/** A proof the test finishes by hand, and the signal it was given. */
function proving() {
  let finish!: (value: PreparedIntent) => void;
  let fail!: (error: Error) => void;
  let signal!: AbortSignal;
  const run = vi.fn((given: AbortSignal) => {
    signal = given;
    return new Promise<PreparedIntent>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
  });
  return {
    run,
    finish: (r = request) => finish(prepared(r)),
    fail: () => fail(new Error("worker failed")),
    signal: () => signal,
  };
}

it("any change to the review's inputs is another request", () => {
  const key = intentRequestKey(request);
  expect(intentRequestKey({ ...request, notes: ["0x" + "07".repeat(32)] })).toBe(key);
  for (const change of [
    { sellShares: 1_999_999_999n }, // the amount
    { startAmount: 991n }, // the quote, the protocol fee or the solver's gas
    { endAmount: 979n }, // the minimum (quote and slippage)
    { expiresAt: 1_380n }, // the expiry
    { auctionStart: 1_021n, auctionEnd: 1_081n }, // the chain's clock
    { notes: ["0x" + "08".repeat(32)] }, // the notes
    { notes: undefined },
    { buyPosition: `0x${"33".repeat(20)}` },
  ] as Partial<IntentRequest>[])
    expect(intentRequestKey({ ...request, ...change })).not.toBe(key);
});

it("confirming adopts the review's own proof once; another review, other notes or a second take get nothing", async () => {
  const review = {};
  const proofs = new OptimisticProofs();
  const work = proving();
  const started = proofs.start(review, request, work.run);
  // The same review and request: the same proof, not a second one.
  expect(proofs.start(review, { ...request }, work.run)).toBe(started);
  expect(work.run).toHaveBeenCalledOnce();
  expect(proofs.take({}, ["0x" + "07".repeat(32)])).toBeUndefined();
  // The wrong owner discards it: it can't be taken after.
  expect(work.signal().aborted).toBe(true);
  expect(proofs.take(review, ["0x" + "07".repeat(32)])).toBeUndefined();

  const again = proving();
  proofs.start(review, request, again.run);
  expect(proofs.take(review, ["0x" + "08".repeat(32)])).toBeUndefined();
  expect(again.signal().aborted).toBe(true);

  const third = proving();
  const kept = proofs.start(review, request, third.run);
  expect(proofs.take(review, ["0x" + "07".repeat(32)])).toBe(kept);
  expect(proofs.take(review, ["0x" + "07".repeat(32)])).toBeUndefined();
  third.finish();
  expect(await kept.result).toEqual(prepared(request));
});

it("a changed review discards its proof, and a discarded proof never comes back, even if it finishes", async () => {
  const review = {};
  const proofs = new OptimisticProofs();
  const first = proving();
  const old = proofs.start(review, request, first.run);
  // The amount changed: a new request replaces the old one at once.
  const second = proving();
  proofs.start(review, { ...request, sellShares: 1n }, second.run);
  expect(first.signal().aborted).toBe(true);
  first.finish();
  expect(await old.result).toBeUndefined();
  // The review closed or another opened.
  proofs.keepOnly({});
  expect(second.signal().aborted).toBe(true);
  expect(proofs.running).toBeUndefined();
  expect(proofs.take(review, ["0x" + "07".repeat(32)])).toBeUndefined();
  // Kept while its own review is on screen.
  const third = proving();
  proofs.start(review, request, third.run);
  proofs.keepOnly(review);
  expect(third.signal().aborted).toBe(false);
  proofs.discard();
  expect(third.signal().aborted).toBe(true);
});

it("a failed proof is no proof: confirming proves afresh", async () => {
  const proofs = new OptimisticProofs();
  const work = proving();
  const review = {};
  const early = proofs.start(review, request, work.run);
  work.fail();
  expect(await early.result).toBeUndefined();
});

it("reports nowhere until adopted, then shows where it stands and follows", () => {
  const proofs = new OptimisticProofs();
  let report!: (message: string, proof?: never) => void;
  const early = proofs.start({}, request, (_, given) => {
    report = given as never;
    return new Promise(() => {});
  });
  report("Generating your private proof…", {
    id: "p",
    phase: "proving",
  } as never);
  const shown = vi.fn();
  early.show(shown);
  expect(shown).toHaveBeenCalledWith("Generating your private proof…", {
    id: "p",
    phase: "proving",
  });
  report("Checking the proof in your browser…", { id: "p" } as never);
  expect(shown).toHaveBeenCalledTimes(2);
  expect(early.progress).toEqual({ id: "p" });
});

it("is used only while its auction is still ahead, or when proving again would end later", () => {
  const allowanceMs = 20_000;
  expect(speculationFresh({ elapsedMs: 0, allowanceMs })).toBe(true);
  expect(
    speculationFresh({
      elapsedMs: allowanceMs - PUBLISH_MARGIN_MS,
      allowanceMs,
    }),
  ).toBe(true);
  expect(
    speculationFresh({
      elapsedMs: allowanceMs - PUBLISH_MARGIN_MS + 1,
      allowanceMs,
    }),
  ).toBe(false);
  // A phone that takes 40 s to prove: a proof 30 s old still ends sooner than a new one.
  expect(
    speculationFresh({
      elapsedMs: 30_000,
      allowanceMs,
      estimatedProofMs: 40_000,
    }),
  ).toBe(true);
  expect(
    speculationFresh({
      elapsedMs: 36_000,
      allowanceMs,
      estimatedProofMs: 40_000,
    }),
  ).toBe(false);
  expect(speculationFresh({ elapsedMs: -1, allowanceMs })).toBe(false);
  expect(speculationFresh({ elapsedMs: Number.NaN, allowanceMs })).toBe(false);
});

it("isn't started on a hidden page, a save-data link or a low battery that isn't charging", () => {
  expect(speculationAllowed({ hidden: false })).toBe(true);
  expect(speculationAllowed({ hidden: true })).toBe(false);
  expect(speculationAllowed({ hidden: false, saveData: true })).toBe(false);
  expect(
    speculationAllowed({
      hidden: false,
      battery: { charging: false, level: 0.15 },
    }),
  ).toBe(false);
  expect(
    speculationAllowed({
      hidden: false,
      battery: { charging: true, level: 0.15 },
    }),
  ).toBe(true);
  expect(
    speculationAllowed({
      hidden: false,
      battery: { charging: false, level: 0.8 },
    }),
  ).toBe(true);
});

it("confirming anything waits until a discarded proof has let go of the wallet", async () => {
  const proofs = new OptimisticProofs();
  const work = proving();
  const review = {};
  proofs.start(review, request, work.run);
  // Its own review keeps it; another review's confirmation ends it and waits for it.
  let released = false;
  const release = proofs.release({}).then(() => (released = true));
  expect(work.signal().aborted).toBe(true);
  await Promise.resolve();
  expect(released).toBe(false);
  work.fail();
  await release;
  expect(released).toBe(true);
  // A take for other notes drops it the same way.
  const other = proving();
  proofs.start(review, request, other.run);
  expect(proofs.take(review, ["0x" + "09".repeat(32)])).toBeUndefined();
  let drained = false;
  const waiting = proofs.release().then(() => (drained = true));
  await Promise.resolve();
  expect(drained).toBe(false);
  other.finish();
  await waiting;
  expect(drained).toBe(true);
});
