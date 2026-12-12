import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { SavedAccount } from "./account-profile";
import {
  accountLabel,
  headerAccount,
  otherAccounts,
  publishAccounts,
  publishOpenAccount,
  switchBusyMessage,
  switchStep,
  switcherRows,
  useSavedAccounts,
} from "./saved-accounts";

const saved = (n: number, label: string, address?: string): SavedAccount => ({
  id: `0x${String(n).repeat(40)}`,
  name: label,
  label,
  createdAt: n,
  ...(address ? { address, avatar: `seed-${n}` } : {}),
});
const one = saved(1, "Account 1", "seal_one");
const two = saved(2, "Account 2", "seal_two");
const three = saved(3, "Account 3");
const accounts = [one, two, three];

describe("the account switcher", () => {
  it("heads the card with the open account, else the one opened last, else the newest", () => {
    expect(headerAccount(accounts, two.id, one.id)).toBe(two);
    expect(headerAccount(accounts, undefined, one.id)).toBe(one);
    expect(headerAccount(accounts, undefined, "0xgone")).toBe(three);
    expect(headerAccount([], undefined)).toBeUndefined();
  });

  it("lists every account in creation order and checks the open one", () => {
    const rows = switcherRows(accounts, two.id);
    expect(rows.map((row) => row.label)).toEqual([
      "Account 1",
      "Account 2",
      "Account 3",
    ]);
    expect(rows.map((row) => row.open)).toEqual([false, true, false]);
    // Locked: nothing is checked.
    expect(switcherRows(accounts).some((row) => row.open)).toBe(false);
  });

  it("switches only when the open account's work is done", () => {
    expect(switchStep(two.id, two.id, true)).toBe("stay");
    expect(switchStep(one.id, two.id, true)).toBe("unlock");
    expect(switchStep(one.id, two.id, false)).toBe("busy");
    // Nothing open: an unlock, whatever is running.
    expect(switchStep(one.id, undefined, false)).toBe("unlock");
    expect(switchBusyMessage("Account 2")).toBe(
      "Account 2 is saving or sending something. Switch once it finishes.",
    );
  });

  it("offers your other accounts as recipients, never the open one or one without an address", () => {
    expect(otherAccounts(accounts, two.id)).toEqual([
      {
        id: one.id,
        name: "Account 1",
        address: "seal_one",
        avatar: "seed-1",
      },
    ]);
    expect(otherAccounts(accounts).map((account) => account.name)).toEqual([
      "Account 1",
      "Account 2",
    ]);
  });

  it("names accounts everywhere from one published list", () => {
    publishAccounts(accounts);
    publishOpenAccount(one.id);
    const Probe = () => {
      const { accounts, open } = useSavedAccounts();
      return createElement("p", null, `${accountLabel(accounts, open)}`);
    };
    expect(renderToStaticMarkup(createElement(Probe))).toBe("<p>Account 1</p>");
    publishAccounts([{ ...one, name: "Savings", label: "Savings" }, two]);
    expect(renderToStaticMarkup(createElement(Probe))).toBe("<p>Savings</p>");
    publishOpenAccount(undefined);
    publishAccounts([]);
  });
});
