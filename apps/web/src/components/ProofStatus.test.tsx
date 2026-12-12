import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ProofStatus, type ProofTiming } from "./ProofStatus";

const timing = (html: string) =>
  html.match(/Elapsed: ([\d.]+) s/)?.[1] ?? "no elapsed time";

describe("ProofStatus between an order's two proofs", () => {
  it("keeps the clock running while the next proof's balance is prepared", () => {
    // The first proof took 5 s and came in 3 s ago; the second has not started.
    const first: ProofTiming = {
      id: "split",
      status: "complete",
      elapsedMs: 5000,
      observedAt: performance.now() - 3000,
    };
    const html = renderToStaticMarkup(
      <ProofStatus
        proofs={[first]}
        total={2}
        detail="Preparing your balance…"
      />,
    );
    expect(Number(timing(html))).toBeGreaterThanOrEqual(7.9);
    expect(html).toContain("Getting your balance ready");
    expect(html).toContain("proof-loading-waiting");
    expect(html).toContain("Preparing your balance…");
  });

  it("stops the clock once every proof is in", () => {
    const done: ProofTiming[] = ["split", "order"].map((id) => ({
      id,
      status: "complete",
      elapsedMs: 4000,
      observedAt: performance.now() - 10_000,
    }));
    const html = renderToStaticMarkup(<ProofStatus proofs={done} total={2} />);
    expect(html).toContain("8.0 s");
    expect(html).not.toContain("proof-loading-waiting");
  });

  it("does not step back when the first of two proofs reports", () => {
    const startedAt = performance.now() - 2000;
    const percent = (html: string) =>
      Number(html.match(/(\d+)% estimated/)?.[1] ?? NaN);
    const before = percent(
      renderToStaticMarkup(
        <ProofStatus preparing startedAt={startedAt} total={2} />,
      ),
    );
    const first: ProofTiming = {
      id: "split",
      status: "generating",
      phase: "loading",
      elapsedMs: 0,
      observedAt: performance.now(),
    };
    const after = percent(
      renderToStaticMarkup(
        <ProofStatus
          proofs={[first]}
          preparing
          startedAt={startedAt}
          total={2}
        />,
      ),
    );
    expect(before).toBeGreaterThan(0);
    expect(after).toBeGreaterThanOrEqual(before);
  });
});
