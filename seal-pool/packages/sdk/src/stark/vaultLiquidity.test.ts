import { describe, expect, it } from "vitest";
import { Interface, ZeroAddress, toBeHex } from "ethers";
import { SEAL_POOL } from "./abi.js";
import { positionId } from "./position.js";
import { positionExitState, type PositionRead } from "./vaultLiquidity.js";

const pool = toBeHex(101, 20);
const aave = toBeHex(102, 20);
const token = toBeHex(103, 20);
const weth = toBeHex(104, 20);
const active = 1n << 56n;
const frozen = 1n << 57n;
const paused = 1n << 60n;
const virtual = 1n << 252n;
const erc20 = new Interface([
  "function balanceOf(address) view returns (uint256)",
]);
const reserve = new Interface([
  "function getConfiguration(address) view returns ((uint256 data))",
  "function getVirtualUnderlyingBalance(address) view returns (uint128)",
]);

// Every call must use the right asset, address and argument list. Fail on extra reads.
function reads() {
  const replies = new Map<string, string>();
  function result(
    to: string,
    abi: Interface,
    method: string,
    args: unknown[],
    values: unknown[],
  ) {
    replies.set(
      to + abi.encodeFunctionData(method, args),
      abi.encodeFunctionResult(method, values),
    );
  }
  const read: PositionRead = async ({ to, data }) => {
    const key = to + data;
    const value = replies.get(key);
    if (!value) throw new Error("Unexpected view call " + key);
    replies.delete(key);
    return value;
  };
  return { read, result, done: () => expect(replies.size).toBe(0) };
}

const noEther = async (): Promise<bigint> => {
  throw new Error("Unexpected ETH read");
};

describe("withdrawable assets", () => {
  it("limits idle ETH to what is owed and skips the quote for an empty position", async () => {
    const position = positionId(ZeroAddress, "idle");
    for (const shares of [0n, 95n]) {
      const { read, result, done } = reads();
      result(pool, SEAL_POOL, "totalShares", [position], [shares]);
      if (shares)
        result(pool, SEAL_POOL, "previewRedeem", [position, shares], [shares]);
      const state = await positionExitState({
        position,
        pool,
        read,
        balance: async (address) => {
          expect(address).toBe(pool);
          return 100n;
        },
      });
      expect(state).toEqual({
        withdrawable: shares,
        owed: shares,
        frozen: false,
      });
      done();
    }
  });

  it("limits idle token withdrawals to the pool's actual token balance", async () => {
    const position = positionId(token, "idle");
    const { read, result, done } = reads();
    result(pool, SEAL_POOL, "totalShares", [position], [120n]);
    result(pool, SEAL_POOL, "previewRedeem", [position, 120n], [120n]);
    result(token, erc20, "balanceOf", [pool], [95n]);
    expect(
      await positionExitState({ position, pool, read, balance: noEther }),
    ).toEqual({ withdrawable: 95n, owed: 120n, frozen: false });
    done();
  });

  it.each([
    {
      name: "a frozen reserve still allows exits",
      flags: active | frozen,
      owed: 106n,
      withdrawable: 106n,
      frozen: true,
    },
    {
      name: "a paused reserve blocks exits",
      flags: active | paused | virtual,
      owed: 106n,
      withdrawable: 0n,
      frozen: false,
      blocked: "paused",
    },
    {
      name: "an inactive reserve takes precedence over paused",
      flags: paused | frozen,
      owed: 106n,
      withdrawable: 0n,
      frozen: true,
      blocked: "inactive",
    },
    {
      name: "available cash below the redemption quote",
      flags: active | virtual,
      owed: 106n,
      withdrawable: 90n,
      frozen: false,
      available: 90n,
    },
    {
      name: "cash above the redemption quote",
      flags: active | virtual,
      owed: 106n,
      withdrawable: 106n,
      frozen: false,
      available: 110n,
    },
    {
      name: "a temporarily empty reserve",
      flags: active | virtual,
      owed: 106n,
      withdrawable: 0n,
      frozen: false,
      available: 0n,
    },
  ])("$name", async ({ flags, name: _, ...expected }) => {
    for (const underlying of [ZeroAddress, token]) {
      const { read, result, done } = reads();
      const asset = underlying === ZeroAddress ? weth : underlying;
      const position = positionId(underlying, "aave");
      result(pool, SEAL_POOL, "totalShares", [position], [100_000_000n]);
      result(
        pool,
        SEAL_POOL,
        "previewRedeem",
        [position, 100_000_000n],
        [expected.owed],
      );
      result(pool, SEAL_POOL, "aavePool", [], [aave]);
      result(aave, reserve, "getConfiguration", [asset], [[flags]]);
      if (expected.available !== undefined)
        result(
          aave,
          reserve,
          "getVirtualUnderlyingBalance",
          [asset],
          [expected.available],
        );
      expect(
        await positionExitState({
          position,
          pool,
          read,
          balance: noEther,
          weth,
        }),
      ).toEqual(expected);
      done();
    }
  });

  it("reports the amount owed even when the reserve or ETH wrapper is absent", async () => {
    const position = positionId(ZeroAddress, "aave");
    for (const address of [ZeroAddress, aave]) {
      const { read, result, done } = reads();
      result(pool, SEAL_POOL, "totalShares", [position], [100n]);
      result(pool, SEAL_POOL, "previewRedeem", [position, 100n], [110n]);
      result(pool, SEAL_POOL, "aavePool", [], [address]);
      expect(
        await positionExitState({
          position,
          pool,
          read,
          balance: noEther,
          weth: address === aave ? undefined : weth,
        }),
      ).toEqual({
        owed: 110n,
        withdrawable: 0n,
        frozen: false,
        blocked: "inactive",
      });
      done();
    }
  });
});
