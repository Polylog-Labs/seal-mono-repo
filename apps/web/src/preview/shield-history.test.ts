import { expect, it } from "vitest";
import { initialDemo } from "./demo";
import { demoPoolHistory } from "./shield-history";

const now = 1_800_000_000_000;

it("produces the same history for the same time and only grows as time passes", () => {
  const account = initialDemo(false, now, ["USDC", "USDT"]);
  const first = demoPoolHistory(account, ["USDC", "USDT"], now);
  expect(demoPoolHistory(account, ["USDC", "USDT"], now)).toEqual(first);
  const later = demoPoolHistory(account, ["USDC", "USDT"], now + 3_600_000);
  const ids = new Set(later.map((event) => event.id));
  // Events within the overlapping window are unchanged.
  expect(
    first
      .filter((event) => event.time > now - 6 * 86_400_000)
      .every((event) => ids.has(event.id)),
  ).toBe(true);
  expect(first.every((event) => event.time <= now)).toBe(true);
});

it("marks the account's own deposits and withdrawals", () => {
  const account = initialDemo(false, now, ["USDC", "USDT"]);
  const mine = demoPoolHistory(account, ["USDC", "USDT"], now).filter(
    (event) => event.mine,
  );
  expect(mine.length).toBe(
    account.activity.filter((entry) =>
      ["deposit", "withdraw", "swap", "send"].includes(entry.kind),
    ).length,
  );
});
