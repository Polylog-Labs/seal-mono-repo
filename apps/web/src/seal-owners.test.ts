import { describe, expect, it } from "vitest";
import { activityAmount } from "./activity-detail";
import { arrivalAmount, recordArrivals } from "./seal-owners";
import type { Activity } from "./types";

const vault = (activity: Activity[] = []) => ({ activity });

describe("arrivalAmount", () => {
  it("is what the payment is worth, not its Aave shares", () => {
    const aave = { symbol: "USDC", decimals: 6, mode: "aave" as const };
    // A share has grown to 1.25 USDC: 8 shares are the 10 USDC sent.
    const rate = { assets: 1_250_000n, shares: 1_000_000_000_000n };
    expect(arrivalAmount(aave, 8_000_000_000_000n, rate)).toBe("10 USDC");
    const idle = { symbol: "USDC", decimals: 6, mode: "idle" as const };
    expect(arrivalAmount(idle, 10_000_000n)).toBe("10 USDC");
  });
});

describe("recordArrivals", () => {
  it("records each direct payment once, as received", () => {
    const v = vault();
    const arrived = [{ key: "123", symbol: "USDC" as const, amount: "5 USDC" }];
    expect(recordArrivals(v, arrived, 1000)).toBe(true);
    expect(v.activity).toEqual([
      {
        id: "arrival:123",
        kind: "receive",
        token: "USDC",
        amount: "5 USDC",
        timestamp: 1000,
        txHash: "",
        address: 0,
      },
    ]);
    // Its row and its detail show the amount, though it has no `detail` text.
    expect(activityAmount(v.activity[0])).toBe("5 USDC");
    // The next sync finds the same note: nothing new.
    expect(recordArrivals(v, arrived, 2000)).toBe(false);
    expect(v.activity).toHaveLength(1);
  });

  it("keeps two equal payments as two rows", () => {
    const v = vault();
    recordArrivals(v, [
      { key: "7", symbol: "USDC", amount: "1 USDC" },
      { key: "7@12", symbol: "USDC", amount: "1 USDC" },
    ]);
    expect(v.activity.map((a) => a.id)).toEqual(["arrival:7@12", "arrival:7"]);
  });

  it("skips a note a claimed link, a collection or a move already names", () => {
    const own = (id: string): Activity => ({
      id,
      kind: "receive",
      token: "USDC",
      amount: "1 USDC",
      timestamp: 1,
      txHash: "0x1",
    });
    const v = vault([
      own("claim:1"),
      own("collect:2"),
      own("move:3"),
      own("collect:4@12"),
    ]);
    expect(
      recordArrivals(
        v,
        ["1", "2", "3", "4"].map((key) => ({
          key,
          symbol: "USDC" as const,
          amount: "1 USDC",
        })),
      ),
    ).toBe(false);
    expect(v.activity).toHaveLength(4);
    // Not another commitment that starts the same.
    expect(
      recordArrivals(v, [{ key: "41", symbol: "USDC", amount: "1 USDC" }]),
    ).toBe(true);
  });
});
