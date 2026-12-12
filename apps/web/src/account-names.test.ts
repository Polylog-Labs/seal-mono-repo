import { describe, expect, it } from "vitest";
import {
  MAX_ACCOUNT_NAME,
  accountLabels,
  cleanAccountName,
  isGenericName,
  nextAccountName,
} from "./account-names";

const account = (id: string, name: string, createdAt: number) => ({
  id: `0x${id.repeat(40).slice(0, 40)}`,
  name,
  createdAt,
});

describe("account names", () => {
  it("shows a generic name as Account N, by creation order, without changing what is saved", () => {
    const first = account("a", "Private account", 1);
    const second = account("b", "Savings", 2);
    const third = account("c", "My account", 3);
    // Listed newest first, as the device lists them: the order shown is still creation order.
    const labels = accountLabels([third, first, second]);
    expect(labels.get(first.id)).toBe("Account 1");
    expect(labels.get(second.id)).toBe("Savings");
    expect(labels.get(third.id)).toBe("Account 3");
    expect(first.name).toBe("Private account");
    expect(isGenericName(" private ACCOUNT ")).toBe(true);
    expect(isGenericName("Account 1")).toBe(false);
  });

  it("names a new account one past the highest Account N, and past the count", () => {
    expect(nextAccountName([])).toBe("Account 1");
    expect(nextAccountName([account("a", "Account 1", 1)])).toBe("Account 2");
    // Two generic accounts read as Account 1 and 2.
    expect(
      nextAccountName([
        account("a", "Private account", 1),
        account("b", "Private account", 2),
      ]),
    ).toBe("Account 3");
    // Account 1 was removed: the next one never repeats Account 2.
    expect(nextAccountName([account("b", "Account 2", 2)])).toBe("Account 3");
    // Renamed accounts still count.
    expect(
      nextAccountName([
        account("a", "Savings", 1),
        account("b", "Spending", 2),
      ]),
    ).toBe("Account 3");
    // A name that only looks like a huge number doesn't run the count away.
    expect(nextAccountName([account("a", "Account 99999999", 1)])).toBe(
      "Account 2",
    );
  });

  it("cleans a name: spaces collapsed, 1 to 40 characters, nothing unprintable", () => {
    expect(cleanAccountName("  Rainy   day  ")).toBe("Rainy day");
    expect(cleanAccountName("x".repeat(MAX_ACCOUNT_NAME))).toHaveLength(40);
    expect(() => cleanAccountName("   ")).toThrow("Name the account");
    expect(() => cleanAccountName("x".repeat(41))).toThrow("40 characters");
    expect(() => cleanAccountName("a\u0007b")).toThrow("can’t be saved");
  });
});
