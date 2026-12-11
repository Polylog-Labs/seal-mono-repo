import { renderToStaticMarkup } from "react-dom/server";
import { formatUnits } from "ethers";
import { describe, expect, it } from "vitest";
import { ActionReview } from "./components/FundsReview";
import {
  CLAIM_FEE_MARGIN_BPS,
  CLAIM_FEE_NOTE,
  fundedClaimFee,
  paymentPlan,
  paymentTerms,
} from "./send-fees";

const usdc = (whole: number) => BigInt(Math.round(whole * 1e6));
const format = (value: bigint) => `${formatUnits(value, 6)} USDC`;
const text = (terms: ReturnType<typeof paymentTerms>) =>
  terms.map(({ label, value }) => `${label}: ${value}`);

describe("a reclaimable payment's claim fee", () => {
  it("is today's claim quote plus 20%, rounded up", () => {
    expect(CLAIM_FEE_MARGIN_BPS).toBe(12_000n);
    expect(fundedClaimFee(usdc(0.05))).toBe(usdc(0.06));
    // Never rounded down below the margin.
    expect(fundedClaimFee(1n)).toBe(2n);
    expect(fundedClaimFee(7n)).toBe(9n);
    expect(fundedClaimFee(0n)).toBe(0n);
  });
});

describe("what a payment carries", () => {
  it("arrives whole: the relay fee and the claim fee come on top", () => {
    const plan = paymentPlan({
      requested: usdc(10),
      available: usdc(100),
      relayFee: usdc(0.05),
      claimFee: usdc(0.06),
    });
    expect(plan).toEqual({
      shares: usdc(10),
      carried: usdc(10.06),
      debit: usdc(10.11),
      whole: false,
    });
    // Direct: no claim fee, so the note carries the amount.
    expect(
      paymentPlan({
        requested: usdc(10),
        available: usdc(100),
        relayFee: usdc(0.05),
      }),
    ).toEqual({
      shares: usdc(10),
      carried: usdc(10),
      debit: usdc(10.05),
      whole: false,
    });
    // From a wallet: only the claim fee is in the asset.
    expect(
      paymentPlan({
        requested: usdc(10),
        available: usdc(10.06),
        claimFee: usdc(0.06),
      }),
    ).toMatchObject({ carried: usdc(10.06), debit: usdc(10.06) });
  });

  it("sends the whole balance less the fees for Max", () => {
    const fees = { relayFee: usdc(0.05), claimFee: usdc(0.06) };
    expect(
      paymentPlan({ requested: usdc(100), available: usdc(100), ...fees }),
    ).toEqual({
      shares: usdc(99.89),
      carried: usdc(99.95),
      debit: usdc(100),
      whole: true,
    });
    // Max as a form rounded it: within 0.01% of the balance.
    expect(
      paymentPlan({
        requested: usdc(1234.56),
        available: usdc(1234.567891),
        ...fees,
      }),
    ).toMatchObject({ shares: usdc(1234.457891), whole: true });
    // A direct payment's Max pays only its relay fee.
    expect(
      paymentPlan({
        requested: usdc(100),
        available: usdc(100),
        relayFee: usdc(0.05),
      }),
    ).toMatchObject({ shares: usdc(99.95), debit: usdc(100), whole: true });
  });

  it("refuses any other amount the fees don't fit, with the most it can send", () => {
    expect(
      paymentPlan({
        requested: usdc(99.95),
        available: usdc(100),
        relayFee: usdc(0.05),
        claimFee: usdc(0.06),
      }),
    ).toEqual({ max: usdc(99.89) });
    // Fees above the whole balance leave nothing to send.
    expect(
      paymentPlan({
        requested: usdc(0.1),
        available: usdc(0.1),
        relayFee: usdc(0.05),
        claimFee: usdc(0.06),
      }),
    ).toEqual({ max: 0n });
  });
});

describe("a payment's review lines", () => {
  it("a relayed reclaimable payment: they receive the amount, you pay both fees", () => {
    expect(
      text(
        paymentTerms({
          receive: usdc(10),
          relayFee: usdc(0.05),
          claimFee: usdc(0.06),
          format,
        }),
      ),
    ).toEqual([
      "They receive: 10.0 USDC",
      "Relay fee: 0.05 USDC",
      "Their claim fee: 0.06 USDC",
      "Total: 10.11 USDC",
    ]);
  });

  it("a direct payment has no claim fee", () => {
    expect(
      text(paymentTerms({ receive: usdc(10), relayFee: usdc(0.05), format })),
    ).toEqual([
      "They receive: 10.0 USDC",
      "Relay fee: 0.05 USDC",
      "Total: 10.05 USDC",
    ]);
    // From a wallet: gas in ETH, nothing on top in the asset.
    expect(text(paymentTerms({ receive: usdc(10), format }))).toEqual([
      "They receive: 10.0 USDC",
      "Network gas: Paid in ETH",
    ]);
  });

  it("from a wallet, a reclaimable payment still carries its claim fee", () => {
    expect(
      text(paymentTerms({ receive: usdc(10), claimFee: usdc(0.06), format })),
    ).toEqual([
      "They receive: 10.0 USDC",
      "Network gas: Paid in ETH",
      "Their claim fee: 0.06 USDC",
      "Total: 10.06 USDC",
    ]);
  });

  it("says so when the claim fee couldn't be quoted", () => {
    expect(
      text(
        paymentTerms({
          receive: usdc(10),
          relayFee: usdc(0.05),
          claimFee: null,
          format,
        }),
      ),
    ).toEqual([
      "They receive: 10.0 USDC",
      "Relay fee: 0.05 USDC",
      "Their claim fee: Not quoted · comes out of the payment",
      "Total: 10.05 USDC",
    ]);
  });

  it("shows in the review with the estimate's note, and offers no choice", () => {
    const html = renderToStaticMarkup(
      <ActionReview
        review={{
          title: "Review transfer",
          symbol: "USDC",
          amount: "10 USDC",
          summaryTitle: "Transfer terms",
          network: "Sepolia",
          details: [],
          note: "",
          terms: paymentTerms({
            receive: usdc(10),
            relayFee: usdc(0.05),
            claimFee: usdc(0.06),
            format,
          }),
          proofNote: CLAIM_FEE_NOTE,
        }}
        busy={false}
        confirm={() => {}}
      />,
    );
    const shown = html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
    expect(shown).toContain("They receive 10.0 USDC");
    expect(shown).toContain("Relay fee 0.05 USDC");
    expect(shown).toContain("Their claim fee 0.06 USDC");
    expect(shown).toContain("Total 10.11 USDC");
    expect(shown).toContain(
      "Their claim fee is today’s quote plus 20%. Any left over is theirs.",
    );
    expect(html).toContain("the rest comes out of the payment");
    expect(html).not.toContain('type="radio"');
  });
});
