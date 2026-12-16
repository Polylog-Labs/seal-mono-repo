import { expect, it } from "vitest";
import { afterMiss, MAX_READING_AGE_MS, type Reading } from "./fee-reading";

it("a failed refresh keeps the last block briefly without renewing it", () => {
  const current: Reading<number> = { state: "ok", value: 123, receivedAt: 100 };
  const cached = afterMiss(current, "offline", 120_100);
  expect(cached).toEqual({ ...current, cached: true });
  expect(afterMiss(cached, "offline", 240_100)).toEqual(cached);
  expect(afterMiss(cached, "offline", 100 + MAX_READING_AGE_MS)).toEqual({
    state: "unavailable",
    reason: "offline",
  });
});

it("a missing or future reading cannot be a cached quote", () => {
  const unavailable = { state: "unavailable", reason: "offline" };
  expect(afterMiss({ state: "loading" }, "offline", 10)).toEqual(unavailable);
  expect(
    afterMiss({ state: "ok", value: 123, receivedAt: 11 }, "offline", 10),
  ).toEqual(unavailable);
});
