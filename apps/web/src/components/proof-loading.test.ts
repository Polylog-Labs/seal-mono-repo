import { afterEach, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  PREPARE_SHARE,
  estimatedProofProgress,
  proofView,
  singleThreadText,
} from "./proof-loading";
import { ProofStatus } from "./ProofStatus";
import { ProofLoading } from "./ProofLoading";
import { DepositProgress } from "./DepositProgress";
afterEach(() => vi.restoreAllMocks());

it("deposits show the seal and confirmation state without private proof messages", () => {
  const html = renderToStaticMarkup(
    createElement(DepositProgress, {
      busy: true,
      transactions: [],
      progress: "Confirm your deposit in your wallet",
      error: "",
    }),
  );
  expect(html).toContain("seal-brand-small.webp");
  expect(html).toContain("Confirm your deposit in your wallet");
  expect(html).not.toMatch(
    /private|Did you know|aria-valuenow|Estimated progress/i,
  );
});

it("preparing has its own label and eases within the bar's first share, never completing it", () => {
  for (const input of [
    { preparing: true, elapsedMs: 0 },
    { preparing: true, elapsedMs: 1000 },
    { phase: "loading" as const, elapsedMs: 3000 },
    { phase: "loading" as const, elapsedMs: 600000 },
  ]) {
    const view = proofView(input);
    expect(view.label).toBe("Preparing proof…");
    expect(view.estimated).toBe(true);
    expect(view.progress).toBeGreaterThanOrEqual(0);
    expect(view.progress).toBeLessThan(PREPARE_SHARE);
  }
  // It moves from the first moment, by time, and only forward.
  let previous = -1;
  for (let ms = 0; ms <= 30000; ms += 100) {
    const next = proofView({ preparing: true, elapsedMs: ms }).progress;
    expect(next).toBeGreaterThan(previous);
    previous = next;
  }
  expect(proofView({ preparing: true, elapsedMs: 1000 }).progress).toBeGreaterThan(1);
  const html = renderToStaticMarkup(
    createElement(ProofLoading, { elapsedMs: 2000, phase: "loading" }),
  );
  expect(html).toContain("Preparing proof…");
  expect(html).toContain('aria-label="Estimated proof progress"');
  expect(html).toContain('aria-valuenow="3"');
  expect(html).toContain("3% estimated");
});

it("proving continues from the first share, paced by this device's expected proving time", () => {
  // Proving picks up where preparing can never reach: the bar only moves forward.
  expect(
    proofView({ phase: "proving", elapsedMs: 90000, provingElapsedMs: 0 })
      .progress,
  ).toBe(PREPARE_SHARE);
  const proving = proofView({
    phase: "proving",
    elapsedMs: 500000,
    provingElapsedMs: 1400,
    estimatedComputeMs: 1400,
  });
  expect(proving.label).toBe("Generating proof");
  expect(proving.estimated).toBe(true);
  // At the expected time: 80% of the proving share.
  expect(proving.progress).toBeCloseTo(PREPARE_SHARE + (100 - PREPARE_SHARE) * 0.8);
  // A slower device's estimate moves the same bar more slowly.
  expect(
    proofView({
      phase: "proving",
      elapsedMs: 1400,
      provingElapsedMs: 1400,
      estimatedComputeMs: 14000,
    }).progress,
  ).toBeCloseTo(PREPARE_SHARE + (100 - PREPARE_SHARE) * 0.08);
  // A long preparation never moves the proving estimate; it holds below 100.
  const late = renderToStaticMarkup(
    createElement(ProofLoading, {
      elapsedMs: 500000,
      provingElapsedMs: 120000,
      phase: "proving",
    }),
  );
  expect(late).toContain('aria-valuenow="95"');
  expect(late).toContain("estimated");
  expect(late).not.toContain('aria-valuenow="100"');
  expect(
    proofView({ phase: "proving", elapsedMs: 1, complete: true }),
  ).toMatchObject({ label: "Proof verified", progress: 100 });
});

it("follows the requested milestones monotonically and holds at 97 until verification", () => {
  expect(estimatedProofProgress(0)).toBe(0);
  expect(estimatedProofProgress(32500)).toBe(40);
  expect(estimatedProofProgress(65000)).toBe(80);
  expect(estimatedProofProgress(80000)).toBe(92);
  expect(estimatedProofProgress(140000)).toBe(97);
  expect(estimatedProofProgress(1000000)).toBe(97);
  let previous = 0;
  for (let ms = 0; ms < 200000; ms += 250) {
    const next = estimatedProofProgress(ms);
    expect(next).toBeGreaterThanOrEqual(previous);
    expect(next).toBeLessThanOrEqual(97);
    previous = next;
  }
});
it("shows no tips and completes only on verification", () => {
  vi.spyOn(Math, "random").mockReturnValue(0);
  const html = (elapsedMs: number, complete = false) =>
    renderToStaticMarkup(createElement(ProofLoading, { elapsedMs, complete }));
  expect(html(0)).not.toContain("While you wait");
  expect(html(0)).not.toContain("Did you know");
  expect(html(4000)).not.toContain("<a ");
  expect(html(240000)).not.toContain('aria-valuenow="100"');
  expect(html(8000, true)).toContain('aria-valuenow="100"');
  expect(html(50000, true)).not.toContain("While you wait");
});

it("shows estimated progress while generating, then keeps the completed bar", () => {
  // Before the worker reports, the action is prepared under "Preparing proof…".
  const preparing = renderToStaticMarkup(
    createElement(ProofStatus, { preparing: true }),
  );
  expect(preparing).toContain("Preparing proof…");
  expect(preparing).toContain('aria-valuenow="0"');
  expect(preparing).toContain("Elapsed: 0.0 s");
  // One indicator: the bar, with the time under it; no spinner in a status box above it.
  expect(preparing.match(/role="progressbar"/g)).toHaveLength(1);
  expect(preparing).not.toContain("spin");
  expect(preparing).not.toContain("proof-status");
  // A proof readying the prover: the same label.
  expect(
    renderToStaticMarkup(
      createElement(ProofStatus, {
        proofs: [
          {
            id: 1,
            status: "generating",
            phase: "loading",
            elapsedMs: 400,
            observedAt: performance.now(),
          },
        ] as never,
      }),
    ),
  ).toContain("Preparing proof…");
  const html = renderToStaticMarkup(
    createElement(ProofStatus, {
      proofs: [
        {
          id: 1,
          circuit: "multiAssetWithdraw",
          status: "generating",
          elapsedMs: 1,
          observedAt: 0,
        },
      ] as never,
    }),
  );
  expect(html).not.toContain("Progress is estimated");
  expect(html).toContain("estimated");
  expect(html).not.toContain("While you wait");
  const complete = renderToStaticMarkup(
    createElement(ProofStatus, {
      proofs: [
        {
          id: 1,
          circuit: "multiAssetWithdraw",
          status: "complete",
          elapsedMs: 60000,
          observedAt: 0,
        },
      ] as never,
    }),
  );
  expect(complete).not.toContain("About 60 seconds");
  expect(complete).not.toContain("While you wait");
  expect(complete).toContain('aria-valuenow="100"');
  // The same one bar, full, says the proof is ready and how long it took.
  expect(complete.match(/role="progressbar"/g)).toHaveLength(1);
  expect(complete).toContain(
    "Private proof ready · Preparation and local proof verification: 60.0 s",
  );
  // A proof that stopped has no bar: a line of its own says so.
  const stopped = renderToStaticMarkup(
    createElement(ProofStatus, {
      proofs: [
        {
          id: 1,
          circuit: "multiAssetWithdraw",
          status: "failed",
          elapsedMs: 3000,
          observedAt: 0,
        },
      ] as never,
    }),
  );
  expect(stopped).toContain("Proof generation stopped");
  expect(stopped).not.toContain('role="progressbar"');
});

it("says why a proof runs on one thread, in place of a generic note", () => {
  const status = (singleThreadReason?: unknown) =>
    renderToStaticMarkup(
      createElement(ProofStatus, {
        proofs: [
          {
            id: 1,
            status: "generating",
            phase: "proving",
            elapsedMs: 100,
            provingElapsedMs: 50,
            threads: 1,
            singleThreadReason,
            observedAt: performance.now(),
          },
        ] as never,
      }),
    );
  expect(status({ code: "not-isolated" })).toContain(
    "Fast mode unavailable: this page isn’t cross-origin isolated. Proving on one thread takes longer.",
  );
  expect(status({ code: "threads-error", message: "Boom." })).toContain(
    "Fast mode unavailable: the multi-threaded prover failed (Boom.). Proving on one thread takes longer.",
  );
  // Threaded proofs say nothing about threads.
  expect(status()).not.toContain("Fast mode");
  for (const code of [
    "not-isolated",
    "no-shared-memory",
    "few-cores",
    "threads-timeout",
    "threads-error",
    "memory",
  ] as const)
    expect(
      singleThreadText({ code, cores: 2, message: "x" } as never),
    ).toMatch(/^Fast mode unavailable: .+\. Proving on one thread takes longer\.$/);
});
