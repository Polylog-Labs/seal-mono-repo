import { describe, expect, it } from "vitest";
import { orderPreparation } from "./order-preparation";

const usdc = (whole: number) => BigInt(Math.round(whole * 1e6));
const base = { symbol: "USDC", decimals: 6, amount: usdc(200) };

describe("order preparation", () => {
  it("is one action: one fee line and a quiet note that it needs two proofs", () => {
    const swap = orderPreparation({
      ...base,
      market: true,
      split: { fee: usdc(0.05) },
    });
    expect(swap.proofs).toBe(2);
    // The split's relay fee is the order's one fee line (its Relayer fee, in the sold token);
    // the relayer pays the split's gas from it, the solver the order's.
    expect(swap.relayFee).toBe(usdc(0.05));
    expect(swap.network).toEqual({
      label: "Network gas",
      value: "Paid by the relayer and the solver",
    });
    expect(swap.terms).toEqual([]);
    expect(
      JSON.stringify(swap, (_, value) =>
        typeof value === "bigint" ? String(value) : value,
      ),
    ).not.toMatch(/Preparation fee|Preparing/);
    expect(swap.proofNote).toEqual({
      text: "This needs 2 private proofs",
      tip: expect.stringMatching(
        /^The order spends whole notes, so the app first splits yours to hold only what the order needs\./,
      ),
    });
    expect(swap.note).toBeUndefined();
    // Without a hold to offer (a note a maker saw), there is nothing to choose.
    expect(swap.ways).toBeUndefined();
    const limit = orderPreparation({ ...base, market: false, split: {} });
    // A wallet pays the gas instead: said, not hidden, and no relayer is paid.
    expect(limit.network).toEqual({
      label: "Network gas",
      value: "Gas paid in ETH by your wallet",
    });
    expect(limit.relayFee).toBeUndefined();
  });

  it("offers holding the whole note instead, for one proof", () => {
    const prepared = orderPreparation({
      ...base,
      market: false,
      split: { fee: usdc(0.05), held: usdc(4999.63) },
    });
    const [split, hold] = prepared.ways!;
    expect(split).toMatchObject({
      id: "split",
      label: "Split first (2 proofs)",
      proofs: 2,
      network: {
        label: "Network gas",
        value: "Paid by the relayer and the solver",
      },
      relayFee: usdc(0.05),
    });
    expect(hold).toEqual({
      id: "hold",
      label: "Hold the whole 4,999.63 USDC until it closes (1 proof)",
      detail: "4,799.63 comes back when it fills, expires or is cancelled.",
      proofs: 1,
      terms: [
        {
          label: "Held until it closes",
          value: "4,999.63 USDC · 4,799.63 USDC returns after",
        },
      ],
      network: { label: "Network gas", value: "Paid by the solver" },
      note: "This limit order holds 4,999.63 USDC of your balance until it fills, expires or is cancelled, and 4,799.63 USDC of it comes back then.",
    });
    expect(hold.proofNote).toBeUndefined();
  });

  it("says plainly what a whole note holds when the balance can't be prepared", () => {
    const held = orderPreparation({
      ...base,
      market: false,
      hold: { held: usdc(799.62), reason: "no-payer" },
    });
    expect(held.proofs).toBe(1);
    expect(held.ways).toBeUndefined();
    expect(held.terms).toEqual([
      {
        label: "Held until it closes",
        value: "799.62 USDC · 599.62 USDC returns after",
      },
    ]);
    expect(held.note).toBe(
      "This limit order holds 799.62 USDC of your balance until it fills, expires or is cancelled, and 599.62 USDC of it comes back then. To hold only 200 USDC, connect a wallet to pay a small network fee first.",
    );
    // A relayer that couldn't be reached: both ways on, a wallet now or the relayer later.
    expect(
      orderPreparation({
        ...base,
        market: false,
        hold: { held: usdc(799.62), reason: "offline" },
      }).note,
    ).toBe(
      "This limit order holds 799.62 USDC of your balance until it fills, expires or is cancelled, and 599.62 USDC of it comes back then. The relayer couldn’t be reached. To hold only 200 USDC, connect a wallet to pay a small network fee, or wait until the relayer is back online.",
    );
    for (const reason of ["no-gas", "relayer", "fee"] as const)
      expect(
        orderPreparation({
          ...base,
          market: true,
          hold: { held: usdc(799.62), reason },
        }).note,
      ).toMatch(/^This swap holds 799\.62 USDC .* 200 USDC/);
  });

  it("explains a whole-note hold when splitting would use up the change", () => {
    const prepared = orderPreparation({
      ...base,
      market: false,
      funds: { held: usdc(203), afterHold: usdc(40), splitHeld: base.amount },
      hold: { held: usdc(203), reason: "split-cost" },
    });
    expect(prepared.proofs).toBe(1);
    expect(prepared.note).toContain(
      "The split fee would use all the funds the split would free",
    );
    expect(prepared.terms).toContainEqual({
      label: "Still spendable",
      value: "40 USDC",
    });
    expect(prepared.relayFee).toBeUndefined();
  });

  it("shows how much an unsplit near-match reserves even when it needs no preparation", () => {
    const prepared = orderPreparation({
      ...base,
      market: false,
      funds: { held: usdc(201), afterHold: usdc(30), splitHeld: base.amount },
    });
    expect(prepared.terms).toEqual([
      { label: "Held until it closes", value: "201 USDC" },
      { label: "Still spendable", value: "30 USDC" },
    ]);
  });

  it("adds nothing for an order that fits its note", () => {
    expect(orderPreparation({ ...base, market: true })).toEqual({
      proofs: 1,
      terms: [],
      network: { label: "Network gas", value: "Paid by the solver" },
    });
  });
});
