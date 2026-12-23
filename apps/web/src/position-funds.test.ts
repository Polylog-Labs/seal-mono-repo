import { describe, expect, it } from "vitest";
import {
  NOTHING_IN_FLIGHT,
  freeFunds,
  fundsShortfall,
  inFlightRemedies,
  largestFunds,
  positionFunds,
  sendFrom,
  shortfallCopy,
  spendFrom,
  untilText,
  type PositionFunds,
} from "./position-funds";

const USDC = 1_000_000n;
const usdc = (value: number) => BigInt(Math.round(value * 1e6));
const amount = (units: bigint) =>
  (Number(units) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 6 });
const now = 1_700_000_000_000;

const funds = (
  mode: "idle" | "aave",
  total: number,
  held = 0,
  expiresInMin = 3,
): PositionFunds => ({
  id: mode,
  mode,
  total: usdc(total),
  held: usdc(held),
  orders: held
    ? [
        {
          id: `order-${mode}`,
          assets: usdc(held),
          expiresAt: now + expiresInMin * 60_000,
        },
      ]
    : [],
  inFlight: NOTHING_IN_FLIGHT,
});

const copy = (
  list: PositionFunds[],
  chosen: string,
  value: number,
  verb: "Sell" | "Withdraw" | "Send" = "Sell",
) => {
  const shortfall = fundsShortfall(list, chosen, usdc(value));
  return (
    shortfall && shortfallCopy(shortfall, { symbol: "USDC", verb, amount, now })
  );
};

describe("the position a sale or withdrawal starts from", () => {
  it("is the one with the most free, not the one listed first", () => {
    const split = [funds("idle", 1993.94), funds("aave", 897.336728)];
    expect(largestFunds(split)?.mode).toBe("idle");
    expect(largestFunds([funds("idle", 10), funds("aave", 897.33)])?.mode).toBe(
      "aave",
    );
  });

  it("counts what open orders hold as not there", () => {
    // 1,994 idle, 1,500 of it in an open order: Aave's 897 is the most that can be spent.
    const list = [funds("idle", 1994, 1500), funds("aave", 897)];
    expect(freeFunds(list[0])).toBe(usdc(494));
    expect(largestFunds(list)?.mode).toBe("aave");
  });

  it("is the first on a tie, and none without positions", () => {
    expect(largestFunds([funds("idle", 0), funds("aave", 0)])?.mode).toBe(
      "idle",
    );
    expect(largestFunds([])).toBeUndefined();
  });
});

describe("the position kept as the balances change", () => {
  it("is the one picked or shown, even when the other holds more", () => {
    const list = [funds("idle", 1993.94), funds("aave", 897.336728)];
    expect(spendFrom(list, "aave")?.mode).toBe("aave");
    expect(spendFrom(list)?.mode).toBe("idle");
    expect(spendFrom(list, "unknown")?.mode).toBe("idle");
  });

  it("stays while open orders hold all of it: its notes come back", () => {
    expect(
      spendFrom([funds("idle", 100, 100), funds("aave", 897)], "idle")?.mode,
    ).toBe("idle");
  });

  it("leaves a drained position for the one that holds the token", () => {
    expect(
      spendFrom([funds("idle", 1994), funds("aave", 0)], "aave")?.mode,
    ).toBe("idle");
    // Nothing anywhere: the pick stands.
    expect(spendFrom([funds("idle", 0), funds("aave", 0)], "aave")?.mode).toBe(
      "aave",
    );
  });
});

describe("an amount that doesn't fit the chosen position", () => {
  const split = [funds("aave", 897.336728), funds("idle", 1993.94)];

  it("fits: nothing to say", () => {
    expect(copy(split, "aave", 897.336728)).toBeUndefined();
    expect(copy(split, "idle", 1000)).toBeUndefined();
    expect(copy(split, "aave", 0)).toBeUndefined();
  });

  it("fits the other position: sell from it, or up to the chosen one's balance", () => {
    expect(copy(split, "aave", 1000)).toEqual({
      lines: ["Your USDC is split: 897.336728 in Aave, 1,993.94 idle."],
      remedies: [
        { kind: "use", label: "Sell from Idle", position: "idle" },
        {
          kind: "use",
          label: "Sell 897.336728 from Aave",
          position: "aave",
          amount: usdc(897.336728),
        },
      ],
    });
  });

  it("fits neither: one at a time, the larger first", () => {
    expect(copy(split, "aave", 2500, "Withdraw")).toEqual({
      lines: [
        "Your USDC is split: 897.336728 in Aave, 1,993.94 idle. Unshield from one at a time.",
      ],
      remedies: [
        {
          kind: "use",
          label: "Unshield 1,993.94 from Idle",
          position: "idle",
          amount: usdc(1993.94),
        },
        {
          kind: "use",
          label: "Unshield 897.336728 from Aave",
          position: "aave",
          amount: usdc(897.336728),
        },
      ],
    });
  });

  it("held by an open order in the chosen position: cancel it, or the free part instead", () => {
    // All of it idle, 100 in an order expiring in 3 minutes.
    const idle = [funds("idle", 2891.28, 100), funds("aave", 0)];
    expect(copy(idle, "idle", 2891.28, "Withdraw")).toEqual({
      lines: [
        "100 USDC is held by an open order until it fills or expires (in 3 min).",
      ],
      remedies: [
        {
          kind: "use",
          label: "Unshield 2,791.28 instead",
          position: "idle",
          amount: usdc(2791.28),
        },
        { kind: "cancel", label: "Cancel the order", order: "order-idle" },
      ],
    });
  });

  it("split and held at once, as the Overview's total: both said, every way out offered", () => {
    // 1,993.94 idle with 100 in an order, 897.34 in Aave: 2,891.28 in all.
    const list = [funds("idle", 1993.94, 100), funds("aave", 897.34)];
    const chosen = largestFunds(list)!;
    expect(chosen.mode).toBe("idle");
    expect(copy(list, chosen.id, 2891.28, "Withdraw")).toEqual({
      lines: [
        "Your USDC is split: 1,893.94 idle, 897.34 in Aave. Unshield from one at a time.",
        "100 USDC is held by an open order until it fills or expires (in 3 min).",
      ],
      remedies: [
        {
          kind: "use",
          label: "Unshield 1,893.94 from Idle",
          position: "idle",
          amount: usdc(1893.94),
        },
        {
          kind: "use",
          label: "Unshield 897.34 from Aave",
          position: "aave",
          amount: usdc(897.34),
        },
        { kind: "cancel", label: "Cancel the order", order: "order-idle" },
      ],
    });
  });

  it("held, with the other position able to pay it: switching comes first", () => {
    const list = [funds("idle", 1993.94, 100), funds("aave", 2000)];
    const result = copy(list, "idle", 1950)!;
    expect(result.lines).toEqual([
      "Your USDC is split: 1,893.94 idle, 2,000 in Aave.",
      "100 USDC is held by an open order until it fills or expires (in 3 min).",
    ]);
    expect(result.remedies.map((r) => r.label)).toEqual([
      "Sell from Aave",
      "Sell 1,893.94 from Idle",
      "Cancel the order",
    ]);
  });

  it("an order in the other position doesn't matter when switching is enough", () => {
    const list = [funds("aave", 897), funds("idle", 1994, 5)];
    expect(copy(list, "aave", 1000)!.lines).toEqual([
      "Your USDC is split: 897 in Aave, 1,989 idle.",
    ]);
  });

  it("more than the token holds in all, in one position: the card's own words say it", () => {
    expect(copy([funds("idle", 25), funds("aave", 0)], "idle", 30)).toEqual({
      lines: [],
      remedies: [],
    });
    expect(
      fundsShortfall([funds("idle", 25), funds("aave", 0)], "idle", usdc(30))
        ?.over,
    ).toBe(true);
  });

  it("several orders: counted, the first to expire named, the largest offered to cancel", () => {
    const idle: PositionFunds = {
      ...funds("idle", 1000),
      held: usdc(300),
      orders: [
        { id: "small", assets: usdc(100), expiresAt: now + 90 * 60_000 },
        { id: "large", assets: usdc(200), expiresAt: now + 3 * 86_400_000 },
      ],
    };
    const result = shortfallCopy(
      fundsShortfall([idle, funds("aave", 0)], "idle", usdc(900))!,
      { symbol: "USDC", verb: "Sell", amount, now },
    );
    expect(result.lines).toEqual([
      "300 USDC is held by 2 open orders until they fill or expire (the first in 2 h).",
    ]);
    expect(result.remedies.at(-1)).toEqual({
      kind: "cancel",
      label: "Cancel an order",
      order: "large",
    });
    // Orders not named: said without a count or a time.
    expect(
      shortfallCopy(
        fundsShortfall(
          [{ ...idle, orders: [] }, funds("aave", 0)],
          "idle",
          usdc(900),
        )!,
        { symbol: "USDC", verb: "Sell", amount, now },
      ),
    ).toEqual({
      lines: ["300 USDC is held by open orders until they fill or expire."],
      remedies: [
        {
          kind: "use",
          label: "Sell 700 instead",
          position: "idle",
          amount: usdc(700),
        },
      ],
    });
    // A card that can't cancel offers only the amount.
    expect(
      shortfallCopy(fundsShortfall([idle], "idle", usdc(900))!, {
        symbol: "USDC",
        verb: "Sell",
        amount,
        now,
        cancel: false,
      }).remedies.map((r) => r.kind),
    ).toEqual(["use"]);
  });
});

describe("the position a send pays from", () => {
  // A payment request for 900 USDC: the app opens the send on Idle until the balances show.
  const request = usdc(900);

  it("is the Aave position when the asset is held only there", () => {
    const list = [funds("idle", 0), funds("aave", 45115.937338)];
    expect(sendFrom(list, request, "idle")?.mode).toBe("aave");
    // Before an amount, as a sale: never an empty position while the other holds the token.
    expect(sendFrom(list, 0n, "idle")?.mode).toBe("aave");
  });

  it("is the Idle position when the asset is held only there", () => {
    const list = [funds("idle", 45115.937338), funds("aave", 0)];
    expect(sendFrom(list, request, "aave")?.mode).toBe("idle");
    expect(sendFrom(list, request, "idle")?.mode).toBe("idle");
  });

  it("keeps the chosen one while it covers the amount, else the one that does", () => {
    const split = [funds("idle", 1000), funds("aave", 45115.937338)];
    expect(sendFrom(split, request, "idle")?.mode).toBe("idle");
    expect(sendFrom(split, request, "aave")?.mode).toBe("aave");
    expect(sendFrom(split, usdc(2000), "idle")?.mode).toBe("aave");
    // Both cover it and none was chosen: the one with the most.
    expect(sendFrom(split, request)?.mode).toBe("aave");
  });

  it("is never a position open orders hold, when the other covers the amount", () => {
    const list = [funds("idle", 1000, 1000), funds("aave", 950)];
    expect(sendFrom(list, request, "idle")?.mode).toBe("aave");
  });

  it("covers neither: the one with the most, as before an amount", () => {
    const split = [funds("idle", 600), funds("aave", 500)];
    expect(sendFrom(split, request, "aave")?.mode).toBe("aave");
    expect(
      sendFrom([funds("idle", 0), funds("aave", 500)], request, "idle")?.mode,
    ).toBe("aave");
  });
});

describe("a send the chosen position can't cover", () => {
  it("names the position that can, with a switch to it", () => {
    expect(
      copy(
        [funds("idle", 0), funds("aave", 45115.937338)],
        "idle",
        900,
        "Send",
      ),
    ).toEqual({
      lines: ["Your Aave position has 45,115.937338 USDC."],
      remedies: [{ kind: "use", label: "Switch to Aave", position: "aave" }],
    });
  });

  it("split, and together they cover it: one at a time", () => {
    expect(
      copy([funds("idle", 600), funds("aave", 500)], "idle", 900, "Send"),
    ).toEqual({
      lines: [
        "Your USDC is split: 600 idle, 500 in Aave. Send from one at a time.",
      ],
      remedies: [
        {
          kind: "use",
          label: "Send 600 from Idle",
          position: "idle",
          amount: usdc(600),
        },
        {
          kind: "use",
          label: "Send 500 from Aave",
          position: "aave",
          amount: usdc(500),
        },
      ],
    });
  });

  it("more than the asset holds: over, for the card's own line", () => {
    const shortfall = fundsShortfall(
      [funds("idle", 0), funds("aave", 800)],
      "idle",
      usdc(900),
    );
    expect(shortfall?.over).toBe(true);
  });
});

describe("each position's funds from the account's notes", () => {
  const IDLE = "0x01",
    AAVE = "0x02";
  it("holds an open order's notes, at the position's share price, never above its balance", () => {
    const result = positionFunds({
      positions: [
        { id: IDLE, mode: "idle" },
        { id: AAVE, mode: "aave" },
      ],
      balances: {
        // 10^6 shares a unit idle; Aave shares are worth 1.1 each.
        [IDLE]: { assets: 1993_940000n, shares: 1993_940000n * USDC },
        [AAVE]: { assets: 1100_000000n, shares: 1000_000000n },
      },
      notes: [
        { asset: 1n, value: 1893_940000n * USDC, leaf: 11n },
        { asset: 1n, value: 100_000000n * USDC, leaf: 12n },
        { asset: 2n, value: 1000_000000n, leaf: 21n },
      ],
      orders: [
        { id: "a", notes: [12n], expiresAt: 1_700_000_180n },
        // Notes no longer spendable hold nothing.
        { id: "b", notes: [99n], expiresAt: 1_700_000_100n },
      ],
    });
    expect(result[IDLE]).toEqual({
      id: IDLE,
      mode: "idle",
      total: 1993_940000n,
      held: 100_000000n,
      orders: [{ id: "a", assets: 100_000000n, expiresAt: 1_700_000_180_000 }],
      inFlight: NOTHING_IN_FLIGHT,
    });
    expect(result[AAVE]).toEqual({
      id: AAVE,
      mode: "aave",
      total: 1100_000000n,
      held: 0n,
      orders: [],
      inFlight: NOTHING_IN_FLIGHT,
    });
  });

  it("an unknown balance holds nothing", () => {
    expect(
      positionFunds({
        positions: [{ id: IDLE, mode: "idle" }],
        balances: {},
        notes: [{ asset: 1n, value: 5n, leaf: 1n }],
        orders: [{ id: "a", notes: [1n], expiresAt: 0n }],
      })[IDLE],
    ).toMatchObject({ total: 0n, held: 0n });
  });
});

describe("an amount that actions in flight stand in the way of", () => {
  /** A payment waiting for its batch, as the app names it from its saved label. */
  const slot = (id: string, assets: number, amount: string, to = "Bob") => ({
    id,
    batch: true,
    assets: usdc(assets),
    amount,
    to,
    by: "5:58 PM",
  });
  const holding = (
    free: number,
    actions: PositionFunds["inFlight"]["actions"],
    change: number,
  ): PositionFunds => ({
    ...funds("idle", free),
    inFlight: {
      assets: actions.reduce((sum, a) => sum + a.assets, 0n),
      change: usdc(change),
      actions,
    },
  });
  const say = (
    position: PositionFunds,
    value: number,
    verb: "Sell" | "Withdraw" | "Send" = "Send",
    options = { sendNow: true, activity: true },
  ) =>
    shortfallCopy(fundsShortfall([position], "idle", usdc(value))!, {
      symbol: "USDC",
      verb,
      amount,
      now,
      ...options,
    });

  it("all of it in one payment waiting for its batch: says which, its change, and offers Send now", () => {
    // One note of 100 USDC; a 5 USDC payment waits for its batch over it.
    const out = say(holding(0, [slot("0xa", 100, "5 USDC")], 94.9), 20);
    expect(out.lines).toEqual([
      "Your USDC is held by a payment waiting in a batch (5 USDC to Bob, by 5:58 PM).",
      "Its change, 94.9 USDC, returns when the batch settles.",
    ]);
    expect(out.remedies).toEqual([
      { kind: "sendNow", id: "0xa", label: "Send the waiting payment now" },
    ]);
    // Never a count of shares.
    expect(out.lines.join(" ")).not.toMatch(/shares/);
  });

  it("part of it: says what is free now, and offers it, beside Send now for each", () => {
    // The owner's case: 3,000 USDC typed, 698.33 free, 2,900 in two batched payments.
    const out = say(
      holding(
        698.33,
        [slot("0xa", 1500, "100 USDC"), slot("0xb", 1400, "200 USDC", "Carol")],
        2600,
      ),
      3000,
    );
    expect(out.lines).toEqual([
      "2,900 USDC is held by 2 payments waiting in a batch.",
      "Their change, 2,600 USDC, returns when they settle.",
      "You can send up to 698.33 USDC now.",
    ]);
    expect(out.remedies).toEqual([
      { kind: "sendNow", id: "0xa", label: "Send the 100 USDC payment now" },
      { kind: "sendNow", id: "0xb", label: "Send the 200 USDC payment now" },
      {
        kind: "use",
        label: "Send 698.33 instead",
        position: "idle",
        amount: usdc(698.33),
      },
    ]);
  });

  it("many payments waiting: Send now for the first few, Activity for the rest", () => {
    const many = ["0xa", "0xb", "0xc", "0xd"].map((id) =>
      slot(id, 10, "1 USDC"),
    );
    const out = say(holding(0, many, 30), 5);
    expect(out.remedies.map((r) => r.kind)).toEqual([
      "sendNow",
      "sendNow",
      "sendNow",
      "activity",
    ]);
    // A card that can't send now offers Activity alone.
    expect(
      say(holding(0, many, 30), 5, "Send", {
        sendNow: false,
        activity: true,
      }).remedies,
    ).toEqual([{ kind: "activity", label: "Open Activity" }]);
  });

  it("an action not waiting for a batch: no Send now, said in the card's verb", () => {
    const direct = {
      id: "0xa",
      batch: false,
      assets: usdc(100),
    };
    const out = say(holding(10, [direct], 60), 50, "Withdraw");
    expect(out.lines).toEqual([
      "100 USDC is held by an action that hasn’t settled yet.",
      "Its change, 60 USDC, returns when it settles.",
      "You can unshield up to 10 USDC now.",
    ]);
    expect(out.remedies.map((r) => r.kind)).toEqual(["use"]);
  });

  it("more than everything, notes in flight included, is simply too much", () => {
    const position = holding(10, [slot("0xa", 100, "5 USDC")], 90);
    expect(fundsShortfall([position], "idle", usdc(111))?.over).toBe(true);
    expect(fundsShortfall([position], "idle", usdc(110))?.over).toBe(false);
  });

  it("are counted per position, from what the account says they spend", () => {
    const IDLE = "0x01",
      AAVE = "0x02";
    const hold = {
      assets: 5n,
      change: 2n,
      actions: [{ id: "0xa", batch: true, assets: 5n }],
    };
    expect(
      positionFunds({
        positions: [
          { id: IDLE, mode: "idle" },
          { id: AAVE, mode: "aave" },
        ],
        balances: { [IDLE]: { assets: 10n, shares: 10n } },
        notes: [],
        orders: [],
        inFlight: { [IDLE]: hold },
      }),
    ).toMatchObject({
      [IDLE]: { total: 10n, inFlight: hold },
      [AAVE]: { total: 0n, inFlight: NOTHING_IN_FLIGHT },
    });
  });
});

it("says when an order expires, in the largest whole unit", () => {
  expect(untilText(now + 2.5 * 60_000, now)).toBe("in 3 min");
  expect(untilText(now + 59 * 60_000, now)).toBe("in 59 min");
  expect(untilText(now + 5 * 3_600_000, now)).toBe("in 5 h");
  expect(untilText(now + 3 * 86_400_000, now)).toBe("in 3 days");
  expect(untilText(now - 1, now)).toBeUndefined();
});

describe("Send now for waiting payments whose amounts aren't known", () => {
  it("numbers them, so each button reads apart", () => {
    const remedies = inFlightRemedies(
      {
        assets: 10n,
        change: 0n,
        actions: [
          { id: "a", batch: true, assets: 5n },
          { id: "b", batch: true, assets: 5n },
        ],
      },
      { sendNow: true, activity: true },
    );
    expect(remedies.map((r) => r.label)).toEqual([
      "Send waiting payment 1 now",
      "Send waiting payment 2 now",
    ]);
  });
});
