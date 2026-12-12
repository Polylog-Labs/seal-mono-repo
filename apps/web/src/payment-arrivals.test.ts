import { describe, expect, it } from "vitest";
import {
  arrivalKeys,
  markPaymentsSeen,
  mergeAnnouncedPayments,
  newPayments,
  paymentsDetail,
  paymentsTitle,
  type ArrivedPayment,
} from "./payment-arrivals";
import type { AccountVault } from "./types";

const ETH = "ETH";
const note = (
  leaf: bigint,
  value: bigint,
  { kind = 1, asset = "USDC" } = {},
): ArrivedPayment => ({
  commitment: leaf.toString(),
  symbol: asset === ETH ? "ETH" : "USDC",
  amount:
    asset === ETH
      ? `${Number(value) / 1e18} ETH`
      : `${Number(value) / 2e6} USDC`,
  address: 0,
  refundable: kind === 2,
});
const found = (payments: ArrivedPayment[], address = 0, label?: string) =>
  payments.map((p) => ({ ...p, address, ...(label ? { label } : {}) }));
const account = (
  fields: Partial<Pick<AccountVault, "announcedPayments" | "activity">> = {},
) =>
  ({ activity: [], announcedPayments: [], ...fields }) as Pick<
    AccountVault,
    "announcedPayments" | "activity"
  >;

describe("payments that arrive by themselves", () => {
  it("tell a new direct payment once: a re-sync or a reload never repeats it", () => {
    const vault = account();
    const sync = found([note(11n, 200_000_000n)]);
    expect(sync).toEqual([
      {
        commitment: "11",
        symbol: "USDC",
        amount: "100 USDC",
        refundable: false,
        address: 0,
      },
    ]);
    const first = newPayments(vault, sync);
    expect(first).toEqual({ fresh: sync, changed: true });
    expect(vault.announcedPayments).toEqual(["11"]);
    expect(paymentsTitle(first.fresh)).toBe("Payment received: 100 USDC");
    // The next sync finds the same note.
    expect(newPayments(vault, found([note(11n, 200_000_000n)]))).toEqual({
      fresh: [],
      changed: false,
    });
    // A reload, or the tab that takes the account over: the saved account, read back.
    const reloaded = structuredClone(vault);
    expect(newPayments(reloaded, sync).fresh).toEqual([]);
  });

  it("count what an account held before it kept a record as seen, then tell what comes after", () => {
    // Saved by an app from before this record existed: payments it already showed.
    const vault = account({
      announcedPayments: undefined,
      activity: [
        { id: "arrival:3", kind: "receive" } as AccountVault["activity"][0],
      ],
    });
    const held = found([note(1n, 2n), note(2n, 4n, { kind: 2 })]);
    expect(newPayments(vault, held)).toEqual({ fresh: [], changed: true });
    // Every payment held, and one its history names at an address this sync skipped.
    expect([...vault.announcedPayments!].sort()).toEqual(["1", "2", "3"]);
    expect(
      newPayments(vault, found([note(3n, 6n, { asset: ETH })])).fresh,
    ).toEqual([]);
    const next = found([note(1n, 2n), note(2n, 4n, { kind: 2 }), note(9n, 8n)]);
    expect(newPayments(vault, next).fresh.map((p) => p.commitment)).toEqual([
      "9",
    ]);
  });

  it("tell a burst as one group: several payments in one sync", () => {
    const vault = account();
    const { fresh } = newPayments(
      vault,
      found([
        note(1n, 200_000_000n),
        note(2n, 20_000_000n, { kind: 2 }),
        note(3n, 10n ** 18n, { asset: ETH }),
      ]),
    );
    expect(fresh).toHaveLength(3);
    expect(paymentsTitle(fresh)).toBe("3 payments received");
    expect(paymentsDetail(fresh)).toBe(
      "100 USDC, 10 USDC and 1 ETH. Claim the reclaimable one in Transfers.",
    );
    expect(newPayments(vault, found([note(1n, 2n)])).fresh).toEqual([]);
  });

  it("never take the account's own money for a payment: change, deposits, swaps, moves, claimed links", () => {
    const vault = account({
      activity: [
        // A payment link this account claimed into its main address.
        { id: "claim:6", kind: "receive" } as AccountVault["activity"][0],
      ],
    });
    const spendable = [note(5n, 5n), note(6n, 5n), note(7n, 5n)];
    const sent = new Set(["5"]);
    const { fresh } = newPayments(vault, found(spendable), sent);
    expect(fresh.map((p) => p.commitment)).toEqual(["7"]);
    // Passed over for good, even once the history that named them is gone.
    expect(
      newPayments(account({ ...vault, activity: [] }), found(spendable)),
    ).toMatchObject({ fresh: [] });
  });

  it("keep a payment the owner imported itself quiet, and do nothing before the first record", () => {
    const vault = account();
    expect(markPaymentsSeen(vault, [42n])).toBe(true);
    expect(markPaymentsSeen(vault, ["42"])).toBe(false);
    expect(newPayments(vault, found([note(42n, 2n)])).fresh).toEqual([]);
    const old = account({ announcedPayments: undefined });
    expect(markPaymentsSeen(old, [42n])).toBe(false);
    expect(old.announcedPayments).toBeUndefined();
  });

  it("merge two copies of an account: what either told stays told", () => {
    expect(mergeAnnouncedPayments(undefined, undefined)).toBeUndefined();
    expect(mergeAnnouncedPayments(["1", "2"], undefined)).toEqual(["1", "2"]);
    expect(mergeAnnouncedPayments(["1"], ["2", "1"])).toEqual(["1", "2"]);
  });

  it("say where a payment is now, and the address it came to", () => {
    const [direct] = found([note(1n, 200_000_000n)]);
    expect(paymentsDetail([direct])).toBe(
      "It’s in your balance. It’s final: nothing to claim.",
    );
    const [held] = found([note(2n, 2n, { kind: 2 })], 2, "For Bob");
    expect(held).toMatchObject({ address: 2, label: "For Bob" });
    expect(paymentsDetail([held])).toBe(
      "Claim it in Transfers to add it to your balance. At your address “For Bob”.",
    );
    const many: ArrivedPayment[] = Array.from({ length: 5 }, (_, i) => ({
      ...direct,
      commitment: String(i),
    }));
    expect(paymentsDetail(many)).toBe(
      "100 USDC, 100 USDC, 100 USDC and 2 more. In your balance now.",
    );
  });
});

describe("arrivalKeys", () => {
  it("keys the first note of a commitment by it, a later one by its leaf too", () => {
    expect(
      arrivalKeys([
        { commitment: "7", index: 9 },
        { commitment: "5", index: 2 },
        { commitment: "7", index: 4 },
      ]),
    ).toEqual(["7@9", "5", "7"]);
  });
});
