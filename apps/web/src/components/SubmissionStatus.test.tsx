import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { SubmissionStatus } from "./SubmissionStatus";
import type { SubmissionState } from "../submission-control";
import { readIntentStatus } from "../intent-status";

const conflicts = [
  { quoteId: "first", label: "Swap 100 USDC → WETH", signed: false },
];
const render = (state: SubmissionState) =>
  renderToStaticMarkup(
    <SubmissionStatus state={state} submit={vi.fn()} now={100} />,
  );

it.each([
  ["processing", "Intent is being processed"],
  ["picked_up", "Intent has been picked up by a solver"],
  ["executing", "Intent is being executed"],
  ["signed", "Transaction prepared"],
  ["broadcast", "Transaction submitted"],
  ["deferred", "Execution delayed"],
])(
  "renders the service's %s stage in the submission dialog",
  (stage, message) => {
    const html = render({
      phase: "confirming",
      method: "relayer",
      intentStatus: readIntentStatus({
        state: "queued",
        progress: {
          stage,
          revision: 2,
          updatedAt: 100,
          history: [
            { stage: "processing", revision: 1, at: 99 },
            { stage, revision: 2, at: 100 },
          ],
        },
      }),
    });
    expect(html).toContain(message);
    // The history is offered only after a problem (here, a deferral), and no clock time shows.
    expect(html.includes("Execution history")).toBe(stage === "deferred");
    expect(html).not.toContain("Last update");
    expect(html).not.toContain("Intent accepted · Waiting for execution");
  },
);

it("preserves the last known stage during a service outage", () => {
  const previous = readIntentStatus({ state: "signed" });
  const html = render({
    phase: "confirming",
    method: "relayer",
    intentStatus: readIntentStatus(
      { state: "unknown", reason: "status_unavailable" },
      previous,
    ),
  });
  expect(html).toContain("Reconnecting");
  expect(html).toContain("Last known status: Transaction prepared");
});

it("names the earlier swap and explains replacement before submission", () => {
  const html = render({ phase: "ready", method: "relayer", conflicts });
  expect(html).toContain("Heads up");
  expect(html).toContain("Swap 100 USDC → WETH");
  expect(html).toContain("Replace pending action");
  expect(html).toContain("when it accepts this one");
  expect(html).toContain("An earlier action may still execute first");
});

it("does not promise cancellation of a signed earlier swap", () => {
  const html = render({
    phase: "ready",
    method: "relayer",
    conflicts: [{ ...conflicts[0], signed: true }],
  });
  expect(html).toContain("If this action confirms first");
  expect(html).not.toContain("cancels an older unsigned intent");
});

it.each(["submitting", "confirming"] as const)(
  "keeps %s free of review warnings and expired proof messages",
  (phase) => {
    const html = render({
      phase,
      method: "relayer",
      conflicts,
      expiresAt: 1,
      relayAccepted: true,
    });
    expect(html).not.toContain("Heads up");
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain("Valid until");
    expect(html).not.toContain("Proof terms expired");
    if (phase === "confirming") {
      expect(html).toContain("Intent accepted · Waiting for execution");
      expect(html).not.toContain("Transaction submitted");
    }
  },
);

it("offers the execution history only after a retry, with the attempt", () => {
  const status = (attempt: number) =>
    render({
      phase: "confirming",
      method: "relayer",
      intentStatus: readIntentStatus({
        state: "queued",
        progress: {
          stage: "executing",
          revision: 2,
          attempt,
          updatedAt: 100,
          history: [
            { stage: "picked_up", revision: 1, at: 99 },
            { stage: "executing", revision: 2, at: 100 },
          ],
        },
      }),
    });
  expect(status(1)).not.toContain("Execution history");
  expect(status(2)).toContain("Execution history · Attempt 2");
});
