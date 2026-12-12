import { expect, it } from "vitest";
import { newDemoAccount, parseDemoAccount } from "./account-cache";

const now = 1_800_000_000_000;
const encode = (v: unknown) =>
  JSON.stringify(v, (_, value) =>
    typeof value === "bigint" ? String(value) : value,
  );

it("keeps a sandbox saved with margin trades, without them", () => {
  const snapshot = newDemoAccount(["USDC", "USDT"], false, now);
  const kept = snapshot.account.activity;
  const saved = {
    ...snapshot,
    account: {
      ...snapshot.account,
      activity: [
        ...kept,
        {
          id: "margin-1",
          kind: "margin",
          token: "USDC",
          amount: "1000000",
          time: now,
          margin: { action: "open", mode: "private" },
        },
      ],
      margin: { positions: [] },
      loops: [],
    },
  };
  const parsed = parseDemoAccount(encode(saved), ["USDC", "USDT"])!;
  expect(parsed).toBeDefined();
  expect(parsed.account.activity).toHaveLength(kept.length);
  expect(parsed.account).not.toHaveProperty("margin");
  expect(parsed.account).not.toHaveProperty("loops");
});
