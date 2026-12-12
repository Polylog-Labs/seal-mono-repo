import { describe, expect, it } from "vitest";
import { ZeroAddress, toBeHex } from "ethers";
import { readWalletBalances } from "./use-wallet-balances";
import type { Config } from "./types";

const USDC = `0x${"11".repeat(20)}`;
const WETH = `0x${"22".repeat(20)}`;
const BROKEN = `0x${"33".repeat(20)}`;
const owner = `0x${"44".repeat(20)}`;
const tokens = [
  { symbol: "USDC", underlying: USDC, decimals: 6 },
  { symbol: "WETH", underlying: WETH, decimals: 18 },
  { symbol: "DAI", underlying: BROKEN, decimals: 18 },
];

function wallet(chainId: bigint) {
  const calls: string[] = [];
  return {
    calls,
    getNetwork: async () => ({ chainId }),
    getBalance: async () => 2n * 10n ** 18n,
    call: async ({ to }: { to: string }) => {
      calls.push(to);
      if (to === BROKEN) throw new Error("node refused");
      return toBeHex(to === USDC ? 1_500_000n : 0n, 32);
    },
  };
}
const config = { chainId: 1 } as Config;

describe("wallet balances", () => {
  it("reads each token and ETH, leaving out only what failed", async () => {
    expect(
      await readWalletBalances(wallet(1n) as never, owner, config, tokens),
    ).toEqual({ tokens: { USDC: 1.5, WETH: 0 }, eth: 2 });
  });

  it("uses the native wallet balance for an ETH position", async () => {
    const connected = wallet(1n);
    const result = await readWalletBalances(connected as never, owner, config, [
      { symbol: "ETH", underlying: ZeroAddress, decimals: 18 },
      ...tokens,
    ]);
    expect(result?.tokens.ETH).toBe(2);
    expect(result?.tokens.WETH).toBe(0);
    expect(connected.calls).not.toContain(ZeroAddress);
  });

  it("reads no balance from a wallet on another network", async () => {
    const other = wallet(5n);
    expect(
      await readWalletBalances(other as never, owner, config, tokens),
    ).toBeUndefined();
    expect(other.calls).toEqual([]);
  });
});
