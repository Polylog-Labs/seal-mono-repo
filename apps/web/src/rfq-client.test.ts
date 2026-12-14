import { expect, it } from "vitest";
import { makerFailureText } from "./rfq-client";
import { MAKER_DID_NOT_SETTLE } from "./rfq-route";
import { errorText } from "./errors";

it("allows a route change only when a failed proof left no reservation", () => {
  const failure = makerFailureText(new Error("Quote expired"), false);
  expect(failure.startsWith(MAKER_DID_NOT_SETTLE)).toBe(true);
  expect(failure).toContain("Your notes are free again");
});

it("does not trust a response or infer a failed settlement from a timeout", () => {
  for (const failure of [
    new Error("Nothing traded. Use Swap now."),
    new DOMException("signal timed out", "TimeoutError"),
    new TypeError("fetch failed"),
  ]) {
    const text = makerFailureText(failure, true, Date.now() / 1000 + 100);
    expect(text).toContain(
      "We couldn’t confirm the swap. It may still settle.",
    );
    expect(text).toContain("Your notes stay reserved until");
    expect(text).toContain("check your balance before trading again");
    expect(text).not.toMatch(/nothing|use swap|timed out|fetch failed/i);
    expect(errorText(new Error(text))).toBe(text);
  }
});

it("does not infer non-settlement after the deadline or promise an unlock time", () => {
  for (const deadline of [1, undefined]) {
    const text = makerFailureText(new Error("Timeout"), true, deadline);
    expect(text).toContain("We couldn’t confirm the swap.");
    expect(text).not.toMatch(/nothing|until|still settle|notes are free/i);
  }
});
