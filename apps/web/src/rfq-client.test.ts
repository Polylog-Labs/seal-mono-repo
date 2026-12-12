import { expect, it } from "vitest";
import { makerFailureText } from "./rfq-client";

it("distinguishes released notes from a proved leg that can still settle", () => {
  const reason = new Error("Maker offline");
  expect(makerFailureText(reason, false)).toContain(
    "Your notes are free again",
  );
  expect(makerFailureText(reason, true)).toContain("Your notes stay reserved");
});

it("says a maker that ran out the trade's time didn't send its side, not that a service is down", () => {
  const timeout = Object.assign(new Error("signal timed out"), {
    name: "TimeoutError",
  });
  for (const late of [timeout, new Error("The maker timed out")]) {
    const text = makerFailureText(late, false);
    expect(text).toContain("It didn’t send its side in time.");
    expect(text).not.toMatch(/RPC|intent service/);
  }
});
