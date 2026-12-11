import { expect, it } from "vitest";
import { refreshCopy } from "./refresh-review";
import { positionSharesText } from "./token-amount";

const idleUsdc = { symbol: "USDC", decimals: 6, mode: "idle" };

it("leads with the withdrawal, and says the note and its fee in USDC, not raw shares", () => {
  // The owner's case: withdraw 1,000 USDC from a 1,993.94160452007-share note a maker saw.
  const copy = refreshCopy({
    what: "withdrawal",
    action: "1,000 USDC",
    note: positionSharesText(idleUsdc, 1_993_941604n, undefined),
    fee: positionSharesText(idleUsdc, 367895n, undefined, "up"),
    notes: 1,
    seenBy: "maker",
  });
  expect(copy.title).toBe("Refresh your note first");
  expect(copy.confirm).toBe("Refresh note");
  expect(copy.lead).toBe(
    "To withdraw 1,000 USDC, first refresh the note it comes from.",
  );
  expect(copy.note).toBe(
    "A maker saw your 1,993.941604 USDC note in a private quote that didn’t settle. One private step gives it a new identity: still yours, same amount, minus a 0.367895 USDC fee. Next: review your withdrawal of 1,000 USDC.",
  );
  expect(copy.terms).toEqual([
    { label: "Note", value: "1,993.941604 USDC" },
    { label: "Relay fee", value: "0.367895 USDC" },
    { label: "Next", value: "Review your withdrawal" },
  ]);
  expect(JSON.stringify(copy)).not.toContain("shares");
});

it("says the same for swaps and payments, two notes, a wallet-paid refresh and a payment's sender", () => {
  const swap = refreshCopy({
    what: "trade",
    action: "100 USDT",
    note: "250 USDT",
    notes: 2,
    seenBy: "maker",
  });
  expect(swap.title).toBe("Refresh your notes first");
  expect(swap.confirm).toBe("Refresh notes");
  expect(swap.lead).toBe(
    "To swap 100 USDT, first refresh the notes it comes from.",
  );
  expect(swap.note).toBe(
    "A maker saw your notes, 250 USDT in all, in a private quote that didn’t settle. One private step gives them a new identity: still yours, same amount. Your wallet pays the network fee in ETH. Next: review your trade of 100 USDT.",
  );
  expect(swap.terms[1]).toEqual({ label: "Network gas", value: "Paid in ETH" });

  const send = refreshCopy({
    what: "payment",
    action: "5 DAI",
    note: "12.5 DAI",
    fee: "0.01 DAI",
    notes: 1,
    seenBy: "sender",
  });
  expect(send.lead).toBe(
    "To send 5 DAI, first refresh the note it comes from.",
  );
  expect(send.note).toMatch(
    /^Your 12\.5 DAI note is a payment you haven’t claimed yet, so its sender would see you spend it\. /,
  );
  expect(send.note).toMatch(/Next: review your payment of 5 DAI\.$/);
});
