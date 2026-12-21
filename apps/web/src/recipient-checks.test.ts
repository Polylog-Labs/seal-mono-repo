import { describe, expect, it, vi } from "vitest";
import {
  depositAddressArgs,
  depositAddressImplementation,
  positionId,
} from "@seal-pool/sdk/stark";
import { ZeroAddress, getAddress } from "ethers";
import {
  BATCH_ETH_PAYEE_GAS,
  EthPayoutRefused,
  ethPayoutCheck,
  lookalike,
  recipientWarnings,
} from "./recipient-checks";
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

  it("recognizes a delegated wallet without treating arbitrary contract code as a delegation", async () => {
    const marker = "0xef0100" + "aB".repeat(20);
    const check = (code: string) =>
      recipientWarnings(
        vault(),
        "withdraw",
        A,
        { getCode: async () => code },
        A,
      );
    expect(await check(marker)).toEqual([
      { level: "caution", message: expect.stringContaining("delegates") },
    ]);
    for (const code of [marker.slice(0, -2), marker + "00", "0x6080604052"]) {
      expect(await check(code)).toEqual([
        { level: "warning", message: expect.stringContaining("contract code") },
      ]);
    }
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

describe("an ETH withdrawal's recipient", () => {
  const FACTORY = "0x00000000000000000000000000000000000000fa";
  const POOL = "0x00000000000000000000000000000000000000a1";
  const USDC = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";
  const payout = {
    pool: POOL,
    amount: 10n ** 18n,
    depositAddressFactories: [FACTORY],
  };
  /** A deposit address of this deployment bound to `token`: an OpenZeppelin 5.2 clone. */
  const depositAddress = (token: string, factory = FACTORY) =>
    `0x363d3d373d3d3d363d73${depositAddressImplementation(factory).slice(2)}5af43d82803e903d91602b57fd5bf3${depositAddressArgs(
      {
        position: positionId(token, "idle"),
        precommitment: `0x${"01".repeat(32)}`,
        hint: `0x${"02".repeat(32)}`,
        maxFee: 0n,
        maxFeeBps: 0,
        rescuer: `0x${"03".repeat(20)}`,
      },
    ).slice(2)}`;
  const node = (code: string, call: (tx: unknown) => Promise<string>) => ({
    getCode: vi.fn(async () => code),
    call: vi.fn(call),
  });
  const accepts = async () => "0x";
  const refuses = async () => {
    throw new Error("execution reverted (no data present)");
  };

  it("refuses one to a SEAL deposit address bound to a token, which can't take or claim ETH (#375)", async () => {
    const usdc = node(depositAddress(USDC), accepts);
    await expect(ethPayoutCheck(A, payout, usdc)).rejects.toThrow(
      EthPayoutRefused,
    );
    await expect(ethPayoutCheck(A, payout, usdc)).rejects.toThrow(
      "This is a SEAL deposit address for a token, and it can’t accept ETH",
    );
    // An address of the factory this deployment replaced, too.
    await expect(
      ethPayoutCheck(
        A,
        {
          ...payout,
          depositAddressFactories: [FACTORY, `0x${"0f".repeat(20)}`],
        },
        node(depositAddress(USDC, `0x${"0f".repeat(20)}`), accepts),
      ),
    ).rejects.toThrow(EthPayoutRefused);
    // An ETH deposit address accepts ETH: only the batch's gas is checked.
    expect(
      await ethPayoutCheck(
        A,
        payout,
        node(depositAddress(ZeroAddress), accepts),
      ),
    ).toEqual({ batch: true, warnings: [] });
    // Another implementation's clone is only a contract.
    expect(
      await ethPayoutCheck(
        A,
        { ...payout, depositAddressFactories: [] },
        node(depositAddress(USDC), accepts),
      ),
    ).toEqual({ batch: true, warnings: [] });
  });

  it("offers a batch only when a send from the pool with a batch payout's gas goes through (#382)", async () => {
    const eoa = node("0x", refuses);
    expect(await ethPayoutCheck(A, payout, eoa)).toEqual({
      batch: true,
      warnings: [],
    });
    expect(eoa.call).not.toHaveBeenCalled();

    const light = node("0x6080604052", accepts);
    expect(await ethPayoutCheck(A, payout, light)).toEqual({
      batch: true,
      warnings: [],
    });
    expect(light.call).toHaveBeenCalledWith({
      from: POOL,
      to: getAddress(A),
      value: 10n ** 18n,
      gasLimit: 21_000n + BATCH_ETH_PAYEE_GAS,
    });
    expect(BATCH_ETH_PAYEE_GAS).toBe(52_300n);

    // A heavy fallback, or a delegated account's.
    for (const code of ["0x6080604052", `0xef0100${"44".repeat(20)}`]) {
      const heavy = await ethPayoutCheck(A, payout, node(code, refuses));
      expect(heavy.batch).toBe(false);
      expect(heavy.warnings).toEqual([
        {
          level: "caution",
          message:
            "This address didn’t accept ETH with the 50,000 gas a batch gives it, so only the direct route is offered.",
        },
      ]);
    }
  });

  it("asks again with one wei when the pool holds less ETH than the payout", async () => {
    const short = node("0x6080604052", async (tx) => {
      if ((tx as { value: bigint }).value > 1n)
        throw new Error("insufficient funds for gas * price + value");
      return "0x";
    });
    expect(await ethPayoutCheck(A, payout, short)).toEqual({
      batch: true,
      warnings: [],
    });
    expect(short.call).toHaveBeenCalledTimes(2);
  });

  it("doesn't offer a batch it couldn't check, and checks nothing without the funding wallet's node", async () => {
    const down = {
      getCode: async () => {
        throw new Error("network");
      },
      call: accepts,
    };
    expect((await ethPayoutCheck(A, payout, down)).batch).toBe(false);
    expect(await ethPayoutCheck(A, payout)).toEqual({
      batch: true,
      warnings: [],
    });
  });

  it("warns that a contract refusing ETH leaves it in the pool", async () => {
    const [warning] = (
      await recipientWarnings(
        vault([{ kind: "withdraw", address: A.toLowerCase() }]),
        "withdraw",
        A,
        contract,
        undefined,
        true,
      )
    ).map((w) => w.message);
    expect(warning).toBe(
      "This address has contract code. If it refuses ETH from the pool, the pool keeps the ETH for it, and only this contract can claim it. Confirm it accepts ETH, or your funds could be lost.",
    );
  });
});
