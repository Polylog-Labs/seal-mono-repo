import { describe, expect, it } from "vitest";
import { lookalike, recipientWarnings } from "./recipient-checks";
import type { AccountVault } from "./types";

const vault = (
  known: { kind: "withdraw" | "payment"; address: string }[] = [],
) =>
  ({
    activity: [],
    contacts: [],
    knownRecipients: known.map((r) => ({ ...r, firstUsedAt: 1 })),
  }) as unknown as AccountVault;
const A = "0x1234567890abcdef1234567890abcdef12345678";
const lookalikeA = "0x1234ffffffffffffffffffffffffffffffff5678";
const eoa = { getCode: async () => "0x" };
const contract = { getCode: async () => "0x6080604052" };

describe("recipient checks", () => {
  it("flags a first withdrawal to a new address, and nothing once it is known", async () => {
    expect(
      (await recipientWarnings(vault(), "withdraw", A, eoa)).map(
        (w) => w.level,
      ),
    ).toEqual(["caution"]);
    expect(
      await recipientWarnings(
        vault([{ kind: "withdraw", address: A.toLowerCase() }]),
        "withdraw",
        A,
        eoa,
      ),
    ).toEqual([]);
    // The funding wallet is always known.
    expect(await recipientWarnings(vault(), "withdraw", A, eoa, A)).toEqual([]);
  });

  it("warns about lookalikes and contracts", async () => {
    const warnings = await recipientWarnings(
      vault([{ kind: "withdraw", address: A.toLowerCase() }]),
      "withdraw",
      lookalikeA,
      contract,
    );
    expect(warnings.map((w) => w.level)).toEqual([
      "warning",
      "caution",
      "warning",
    ]);
    expect(warnings[0].message).toMatch(
      /starts and ends like one you used before/,
    );
    expect(warnings[2].message).toMatch(/contract/);
    expect(lookalike("withdraw", A, [lookalikeA])).toBe(lookalikeA);
    expect(lookalike("withdraw", A, [A.toLowerCase()])).toBeUndefined();
  });

  it("flags the first payment to a SEAL address", async () => {
    const address = "seal_eyJzcGVuZCI6IjEyMyJ9abcd";
    expect(
      (await recipientWarnings(vault(), "payment", address)).map(
        (w) => w.level,
      ),
    ).toEqual(["caution"]);
    expect(
      await recipientWarnings(
        vault([{ kind: "payment", address }]),
        "payment",
        address,
      ),
    ).toEqual([]);
  });
});
