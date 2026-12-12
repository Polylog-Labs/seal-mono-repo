import { afterEach, expect, it, vi } from "vitest";
import {
  intentStatusDetail,
  intentStatusTitle,
  observeIntentSubmission,
  readIntentStatus,
} from "./intent-status";

afterEach(() => vi.useRealTimers());
const status = (stage: string, revision = 1) => ({
  state: "queued",
  progress: {
    stage,
    revision,
    updatedAt: 100,
    attempt: 1,
    history: [
      { stage: "processing", at: 99, revision: 0 },
      { stage, at: 100, revision },
    ],
  },
});

it("shows solver observations without treating service confirmation as verified success", () => {
  expect(intentStatusTitle(readIntentStatus(status("picked_up")))).toContain(
    "picked up by a solver",
  );
  expect(intentStatusTitle(readIntentStatus(status("executing")))).toBe(
    "Intent is being executed",
  );
  expect(intentStatusTitle(readIntentStatus(status("confirmed")))).toBe(
    "Verifying on-chain confirmation",
  );
  expect(
    readIntentStatus({
      state: "broadcast",
      executionState: "deferred",
      reason: "daily_budget",
    }).stage,
  ).toBe("deferred");
  expect(
    readIntentStatus({ state: "rejected", reason: "transaction_reverted" })
      .stage,
  ).toBe("reverted");
});

it("preserves newer progress and the last known stage through outages", () => {
  const sending = readIntentStatus(status("signed", 5));
  expect(readIntentStatus(status("processing", 2), sending).stage).toBe(
    "signed",
  );
  const disconnected = readIntentStatus(
    { state: "unknown", reason: "status_unavailable" },
    sending,
  );
  expect(disconnected.stage).toBe("signed");
  expect(intentStatusTitle(disconnected)).toContain("Reconnecting");
  expect(intentStatusDetail(disconnected)).toContain("Last known status");
  expect(
    readIntentStatus(status("broadcast", 6), disconnected).reconnecting,
  ).toBe(false);
});

it("bounds history and ignores unknown provider details and malformed hashes", () => {
  const parsed = readIntentStatus({
    ...status("deferred"),
    reason: "secret_provider_error",
    transactionHash: "invalid",
    progress: {
      ...status("deferred").progress,
      history: Array.from({ length: 80 }, (_, revision) => ({
        stage: "queued",
        revision,
        at: 100,
      })),
    },
  });
  expect(parsed.history).toHaveLength(24);
  expect(parsed.transactionHash).toBeUndefined();
  expect(intentStatusDetail(parsed)).not.toContain("secret_provider_error");
  expect(intentStatusDetail({ ...parsed, reason: "constructor" })).toBeTypeOf(
    "string",
  );
  expect(
    readIntentStatus({
      progress: {
        stage: "invented",
        history: [null, {}, { stage: "queued", at: -1 }],
      },
    }).history,
  ).toEqual([]);
});

it("polls while POST is pending, submits once, and stops polling when it completes", async () => {
  vi.useFakeTimers();
  let complete!: (value: unknown) => void;
  const submit = vi.fn(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  const poll = vi.fn(async () => status("picked_up", 2));
  const observe = vi.fn();
  const result = observeIntentSubmission(submit, poll, observe, vi.fn());
  await vi.advanceTimersByTimeAsync(749);
  expect(poll).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(observe).toHaveBeenCalledWith(status("picked_up", 2));
  complete(status("signed", 3));
  await result;
  await vi.advanceTimersByTimeAsync(15000);
  expect(poll).toHaveBeenCalledTimes(1);
  expect(submit).toHaveBeenCalledTimes(1);
  expect(observe).toHaveBeenLastCalledWith(status("signed", 3));
  expect(vi.getTimerCount()).toBe(0);
});

it("aborts an in-flight status read without cancelling or repeating submission", async () => {
  vi.useFakeTimers();
  let complete!: (value: unknown) => void;
  let aborted = false;
  const result = observeIntentSubmission(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
    (signal) =>
      new Promise((_, reject) =>
        signal.addEventListener("abort", () => {
          aborted = true;
          reject(signal.reason);
        }),
      ),
    vi.fn(),
    vi.fn(),
  );
  await vi.advanceTimersByTimeAsync(750);
  complete({ state: "broadcast" });
  await result;
  expect(aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it("retains observed stages when later status responses omit history", () => {
  const processing = readIntentStatus(status("processing", 1));
  const pickedUp = readIntentStatus(
    {
      state: "queued",
      progress: {
        stage: "picked_up",
        revision: 2,
        history: [{ stage: "picked_up", revision: 2, at: 101 }],
      },
    },
    processing,
  );
  const broadcast = readIntentStatus(
    { state: "broadcast", progress: { revision: 3 } },
    pickedUp,
  );
  expect(broadcast.history.map((event) => event.stage)).toContain("processing");
  expect(broadcast.history.map((event) => event.stage)).toContain("picked_up");
  expect(broadcast.stage).toBe("broadcast");
});

it("observes early stages individually, then backs off without retrying submission", async () => {
  vi.useFakeTimers();
  let complete!: (value: unknown) => void;
  const submit = vi.fn(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  const poll = vi
    .fn()
    .mockResolvedValueOnce(status("processing", 1))
    .mockResolvedValueOnce(status("picked_up", 2))
    .mockResolvedValue(status("executing", 3));
  const observe = vi.fn();
  const result = observeIntentSubmission(submit, poll, observe, vi.fn());
  for (const stage of ["processing", "picked_up", "executing"]) {
    await vi.advanceTimersByTimeAsync(750);
    expect(observe).toHaveBeenLastCalledWith(
      expect.objectContaining({ progress: expect.objectContaining({ stage }) }),
    );
  }
  await vi.advanceTimersByTimeAsync(17 * 750);
  expect(poll).toHaveBeenCalledTimes(20);
  await vi.advanceTimersByTimeAsync(4999);
  expect(poll).toHaveBeenCalledTimes(20);
  await vi.advanceTimersByTimeAsync(1);
  expect(poll).toHaveBeenCalledTimes(21);
  complete(status("broadcast", 4));
  await result;
  expect(submit).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
