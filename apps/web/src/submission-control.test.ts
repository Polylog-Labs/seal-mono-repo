import { expect, it, vi } from "vitest";
import { SubmissionControl } from "./submission-control";
import { readIntentStatus } from "./intent-status";

it("distinguishes transient solver work from durable acceptance and preserves progress on minimize", () => {
  const control = new SubmissionControl(vi.fn());
  control.intentProgress(
    readIntentStatus({ state: "unknown", progress: { stage: "simulating" } }),
  );
  expect(control.state.relayAccepted).toBe(false);
  expect(control.state.intentStatus?.stage).toBe("simulating");
  expect(control.cancel()).toBe(false);
  expect(control.signal.aborted).toBe(false);
  control.intentProgress(readIntentStatus({ state: "signed" }));
  expect(control.state.relayAccepted).toBe(true);
  control.confirming(`0x${"ab".repeat(32)}`, 1);
  expect(control.state.intentStatus?.stage).toBe("broadcast");
});

it("requires explicit approval and consumes it once", async () => {
  const changed = vi.fn();
  const control = new SubmissionControl(changed);
  const submitted = vi.fn();
  const action = control.review("wallet", 100).then(submitted);
  await Promise.resolve();
  expect(submitted).not.toHaveBeenCalled();
  expect(control.state).toEqual({
    phase: "ready",
    method: "wallet",
    expiresAt: 100,
  });
  expect(control.approve(99)).toBe(true);
  expect(control.approve(99)).toBe(false);
  await action;
  expect(submitted).toHaveBeenCalledOnce();
});

it("rejects an expired proof without releasing it", async () => {
  const control = new SubmissionControl(vi.fn());
  const gate = control.review("relayer", 100);
  const rejected = expect(gate).rejects.toThrow("cancelled");
  expect(control.approve(100)).toBe(false);
  control.cancel();
  await rejected;
});

it("cancels both generation and a ready proof before submission", async () => {
  const proving = new SubmissionControl(vi.fn());
  expect(proving.cancel()).toBe(true);
  expect(() => proving.beginProof()).toThrow("cancelled");
  const ready = new SubmissionControl(vi.fn());
  const gate = ready.review("wallet");
  const rejected = expect(gate).rejects.toThrow("cancelled");
  ready.cancel();
  expect(ready.approve()).toBe(false);
  await rejected;
});

it("keeps tracking a submitted batch after dismissal but cancels subsequent batches", async () => {
  const control = new SubmissionControl(vi.fn());
  const gate = control.review("relayer");
  control.approve();
  await gate;
  expect(control.cancel()).toBe(false);
  expect(control.signal.aborted).toBe(false);
  control.confirming();
  expect(control.state.phase).toBe("confirming");
  expect(() => control.beginProof()).toThrow("Further batches cancelled");
});
