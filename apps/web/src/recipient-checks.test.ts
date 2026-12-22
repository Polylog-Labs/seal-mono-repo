import { describe, expect, it, vi } from "vitest";
import {
  depositAddressArgs,
  depositAddressImplementation,
  positionId,
} from "@seal-pool/sdk/stark";
import {
  BrowserProvider,
  Network,
  ZeroAddress,
  getAddress,
  type TransactionRequest,
} from "ethers";
import {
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
  const UNCHECKED =
    "Couldn’t check that this address accepts ETH from a batch, so only the direct route is offered. If it is a contract that refuses ETH, the pool keeps the ETH for it, and only that contract can claim it.";
  const payout = {
    chainId: 1,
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
  const node = (
    code: string,
    call: (tx: TransactionRequest) => Promise<string>,
    chainId = 1n,
  ) => ({
    getNetwork: vi.fn(async () => new Network("", chainId)),
    getCode: vi.fn(async () => code),
    call: vi.fn(call),
  });
  const accepts = async () => "0x";
  /** An `eth_call` the wallet's node answers with `error`, as ethers reports it. */
  const fails =
    (error: { code: number; message: string; data?: unknown }) =>
    async (tx: TransactionRequest) =>
      new BrowserProvider(
        {
          request: async ({ method }: { method: string }) => {
            if (method === "eth_chainId") return "0x1";
            throw error;
          },
        },
        "any",
      ).call(tx);
  const refuses = fails({ code: 3, message: "execution reverted", data: "0x" });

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
      // The gas the relayer's own check gives it.
      gasLimit: 71_000n,
    });

    // A heavy fallback, a delegated account's, and a refusal a wallet wraps in its own error.
    const wrapped = fails({
      code: -32603,
      message: "Internal JSON-RPC error.",
      data: { code: -32000, message: "out of gas" },
    });
    for (const [code, call] of [
      ["0x6080604052", refuses],
      [`0xef0100${"44".repeat(20)}`, refuses],
      ["0x6080604052", wrapped],
    ] as const) {
      const heavy = await ethPayoutCheck(A, payout, node(code, call));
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

  it.each([
    // The pool holds less ETH than the payout, as with an Aave position's.
    { code: -32000, message: "insufficient funds for gas * price + value" },
    { code: -32005, message: "Too many requests" },
  ])(
    "offers only the direct route when the node can't run the call ($message)",
    async (error) => {
      const call = vi.fn(fails(error));
      const check = await ethPayoutCheck(A, payout, node("0x6080604052", call));
      expect(check).toEqual({
        batch: false,
        warnings: [{ level: "caution", message: UNCHECKED }],
      });
      expect(call).toHaveBeenCalledTimes(1);
    },
  );

  it("asks nothing of a funding wallet on another chain, and offers only the direct route", async () => {
    // A contract here can have no code there.
    const elsewhere = node("0x", accepts, 8453n);
    expect(await ethPayoutCheck(A, payout, elsewhere)).toEqual({
      batch: false,
      warnings: [{ level: "caution", message: UNCHECKED }],
    });
    expect(elsewhere.getCode).not.toHaveBeenCalled();
  });

  it("doesn't offer a batch it couldn't check, and checks nothing without the funding wallet's node", async () => {
    const down = {
      ...node("0x", accepts),
      getCode: async () => {
        throw new Error("network");
      },
    };
    expect(await ethPayoutCheck(A, payout, down)).toEqual({
      batch: false,
      warnings: [{ level: "caution", message: UNCHECKED }],
    });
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
