import { describe, expect, it } from "vitest";
import { recordArrivals } from "./seal-owners";
import type { Activity } from "./types";

const vault = (activity: Activity[] = []) => ({ activity });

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
    const v = vault([own("claim:1"), own("collect:2"), own("move:3")]);
    expect(
      recordArrivals(
        v,
        ["1", "2", "3"].map((key) => ({
          key,
          symbol: "USDC" as const,
          amount: "1 USDC",
        })),
      ),
    ).toBe(false);
    expect(v.activity).toHaveLength(3);
  });
});
