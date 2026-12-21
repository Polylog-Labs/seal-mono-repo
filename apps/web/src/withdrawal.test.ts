import { describe, expect, it } from "vitest";
import { batchPayoutDeferred } from "./deferred-payout";
import { grossForPayout } from "@seal-pool/sdk/stark";
import { withdrawalRequest, settledWithdrawal } from "./withdrawal";

const recipient = "0x0000000000000000000000000000000000000001";
const direct = {
  publicFee: 10_606000n,
  executor: "0x0000000000000000000000000000000000000002",
};
const batch = { ...direct, publicFee: 1_000000n };
const idle: Parameters<typeof withdrawalRequest>[0] = {
  quote: (assets) => ({ assets }),
  sharesForNet: (net, address, relay) =>
    grossForPayout(net, undefined, address, relay),
};

describe("withdrawal review", () => {
  it("keeps the typed payout when switching routes or pricing a new root", () => {
    const request = withdrawalRequest(
      idle,
      recipient,
      5_000_000000n,
      5_020_000000n,
    );
    for (const offer of [
      undefined,
      batch,
      direct,
      { ...direct, publicFee: 12_000000n },
    ]) {
      const total = 5_000_000000n + (offer?.publicFee ?? 0n);
      expect(request.sharesFor(offer)).toBe(total);
      expect(request.price(offer)).toMatchObject({
        shares: total,
        debit: total,
        minAssets: total,
        net: 5_000_000000n,
      });
    }
  });
  it("allows the exact last unit but never shrinks a manual payout to cover a fee", () => {
    const request = withdrawalRequest(
      idle,
      recipient,
      5_000_000000n,
      5_010_606000n,
    );
    expect(request.price(direct).net).toBe(5_000_000000n);
    expect(() =>
      request.price({ ...direct, publicFee: direct.publicFee + 1n }),
    ).toThrow("MAX");
    expect(() => withdrawalRequest(idle, recipient, 0n, 1n)).toThrow(
      "positive",
    );
  });
  it("redeems all free shares for MAX and only deducts the chosen fee once", () => {
    const request = withdrawalRequest(idle, recipient, "max", 5_000_000000n);
    expect(request.price(direct)).toMatchObject({
      net: 4_989_394000n,
      shares: 5_000_000000n,
    });
    expect(request.price(batch)).toMatchObject({
      net: 4_999_000000n,
      shares: 5_000_000000n,
    });
    expect(() =>
      withdrawalRequest(idle, recipient, "max", direct.publicFee).price(direct),
    ).toThrow("too small");
  });
  it("accounts for Aave's separate scaled debits without increasing the requested fee", () => {
    const index = 15n * 10n ** 26n;
    const request = withdrawalRequest(
      {
        quote: (shares) => ({ assets: shares / 10n, index }),
        sharesForNet: (net, address, relay) =>
          10n * grossForPayout(net, index, address, relay),
      },
      recipient,
      2n,
      40n,
    );
    // A net of two is unrepresentable at this index. A gross of three pays
    // only one. Four is the first gross that covers the target, and pays three.
    expect(request.price({ ...direct, publicFee: 1n })).toMatchObject({
      shares: 40n,
      debit: 4n,
      assets: 4n,
      net: 3n,
      fee: 1n,
      minAssets: 3n,
    });
  });
  it("uses the mined payout for this withdrawal, including accrued yield", () => {
    const event = {
      event: "Payout" as const,
      block: 1,
      index: 0,
      tx: "0xaa",
      recipient,
      relayer: direct.executor,
      positionId: "0x00",
      shares: "120",
      assets: "105",
      fee: "4",
    };
    const logs = [event, { ...event, shares: "130", assets: "110" }];
    expect(settledWithdrawal(logs, "0xAA", "0", recipient, 120n)).toEqual({
      assets: 105n,
      net: 101n,
      deferred: false,
    });
    const refused = (payee: string) => ({
      event: "PayoutDeferred" as const,
      block: 1,
      index: 1,
      tx: "0xaa",
      payee,
      amount: "101",
    });
    expect(
      settledWithdrawal(
        [...logs, { ...refused(recipient), amount: "106" }],
        "0xaa",
        "0",
        recipient,
        120n,
      )?.deferred,
    ).toBe(false);
    const spend = (nf: [string, string]) => ({
      event: "Transact" as const,
      tx: event.tx,
      block: event.block,
      index: 0,
      nf,
      cm: ["1", "2", "3"] as [string, string, string],
      firstIndex: 0,
      memoHash: "",
      hint: "",
    });
    const batch = [
      spend(["1", "2"]),
      event,
      spend(["3", "4"]),
      event,
      refused(recipient),
    ];
    expect(batchPayoutDeferred(batch, "0xAA", ["1", "2"])).toBe(false);
    expect(batchPayoutDeferred(batch, "0xAA", ["3", "4"])).toBe(true);
    expect(batchPayoutDeferred(batch, "0xBB", ["3", "4"])).toBe(false);
    // Only this recipient's refusal counts: a batch pays others, and the relayer, too.
    for (const [payee, deferred] of [
      [recipient, true],
      [direct.executor, false],
    ] as const)
      expect(
        settledWithdrawal(
          [event, refused(payee), logs[1]],
          "0xaa",
          "0",
          recipient,
          120n,
        ),
      ).toMatchObject({ deferred });
    expect(
      settledWithdrawal(logs, "0xbb", "0", recipient, 120n),
    ).toBeUndefined();
    expect(
      settledWithdrawal(logs, "0xaa", "0", direct.executor, 120n),
    ).toBeUndefined();
  });
});
