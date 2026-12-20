import { describe, expect, it } from "vitest";
import { AbiCoder, getAddress, id, toBeHex, type Provider } from "ethers";
import { FalseRateError } from "@seal-pool/sdk/stark";
import {
  SharesOutOfRangeError,
  VIRTUAL_SHARES,
  convertToAssets,
  poolPreviewRedeem,
  previewDeposit,
  previewRedeem,
  previewWithdraw,
  vaultPreviewDeposit,
  vaultPreviewMint,
  vaultPreviewWithdraw,
  vaultTotals,
  type VaultTotals,
} from "./vault-math";

const UINT256 = (1n << 256n) - 1n;
/** Independent integer arithmetic for the Aave position share conversions. */
const solidity = {
  mulDiv(x: bigint, y: bigint, d: bigint, ceil: boolean) {
    if (d === 0n) throw new Error("division by zero");
    const result = ceil ? (x * y + d - 1n) / d : (x * y) / d;
    if (result > UINT256) throw new Error("overflow");
    return result;
  },
  toShares: (t: VaultTotals, assets: bigint, ceil: boolean) =>
    solidity.mulDiv(
      assets,
      t.totalSupply + 10n ** 6n,
      t.totalAssets + 1n,
      ceil,
    ),
  toAssets: (t: VaultTotals, shares: bigint, ceil: boolean) =>
    solidity.mulDiv(
      shares,
      t.totalAssets + 1n,
      t.totalSupply + 10n ** 6n,
      ceil,
    ),
  previewDeposit: (t: VaultTotals, assets: bigint) =>
    solidity.toShares(t, assets, false),
  previewWithdraw: (t: VaultTotals, assets: bigint) =>
    solidity.toShares(t, assets, true),
  previewMint: (t: VaultTotals, shares: bigint) =>
    solidity.toAssets(t, shares, true),
  poolPreviewRedeem(t: VaultTotals, shares: bigint) {
    if (shares > t.poolShares) throw new Error("SharesOutOfRange");
    return shares === 0n ? 0n : solidity.toAssets(t, shares, false);
  },
};

/** A small deterministic generator, so a failure reproduces. */
function generator(seed: bigint) {
  let state = seed;
  return (bits: number) => {
    let value = 0n;
    for (let i = 0; i < bits; i += 32) {
      state =
        (state * 6364136223846793005n + 1442695040888963407n) &
        ((1n << 64n) - 1n);
      value = (value << 32n) | (state >> 32n);
    }
    return value & ((1n << BigInt(bits)) - 1n);
  };
}

describe("the vaults' ERC-4626 math, computed locally", () => {
  it("matches the Solidity tests' own numbers: one 1,000 USDC deposit into an empty vault", () => {
    const empty = { totalAssets: 0n, totalSupply: 0n, poolShares: 0n };
    const shares = vaultPreviewDeposit(empty, 1000_000000n);
    // Six virtual-share decimals.
    expect(shares).toBe(1000_000000n * VIRTUAL_SHARES);
    const after = {
      totalAssets: 1000_000000n,
      totalSupply: shares,
      poolShares: shares,
    };
    // AaveV3Vault.t.sol: previewRedeem(shares / 2) == 500e6, redeem(shares) == 1000e6.
    expect(poolPreviewRedeem(after, shares / 2n)).toBe(500_000000n);
    expect(poolPreviewRedeem(after, shares)).toBe(1000_000000n);
    expect(convertToAssets(after, shares)).toBe(1000_000000n);
  });

  it("equals the contracts' previews over many random states and amounts", () => {
    const random = generator(0x5ea1n);
    const sizes = [1, 8, 40, 64, 96, 128];
    for (let i = 0; i < 4000; i++) {
      const pick = () => sizes[Number(random(8)) % sizes.length];
      const totalAssets = random(pick());
      const totalSupply = random(pick());
      const poolShares = random(1) ? totalSupply : random(pick());
      const t = { totalAssets, totalSupply, poolShares };
      const amount = random(pick());
      const shares = i % 7 === 0 ? poolShares : random(pick());
      expect(vaultPreviewDeposit(t, amount)).toBe(
        solidity.previewDeposit(t, amount),
      );
      expect(vaultPreviewWithdraw(t, amount)).toBe(
        solidity.previewWithdraw(t, amount),
      );
      expect(vaultPreviewMint(t, shares)).toBe(solidity.previewMint(t, shares));
      let expected: bigint | "revert";
      try {
        expected = solidity.poolPreviewRedeem(t, shares);
      } catch {
        expected = "revert";
      }
      if (expected === "revert")
        expect(() => poolPreviewRedeem(t, shares)).toThrow(
          SharesOutOfRangeError,
        );
      else expect(poolPreviewRedeem(t, shares)).toBe(expected);
    }
  });

  it("rounds as the vaults do: deposits and redemptions down, withdrawals and mints up", () => {
    const t = {
      totalAssets: 1_000_003n,
      totalSupply: 999_999_999_997n,
      poolShares: 10n ** 30n,
    };
    for (const assets of [1n, 7n, 1_234_567n, 10n ** 12n]) {
      expect(vaultPreviewWithdraw(t, assets)).toBeGreaterThanOrEqual(
        vaultPreviewDeposit(t, assets),
      );
      // A round trip never pays out more than went in.
      expect(
        poolPreviewRedeem(t, vaultPreviewDeposit(t, assets)),
      ).toBeLessThanOrEqual(assets);
    }
    expect(poolPreviewRedeem(t, 0n)).toBe(0n);
    expect(() => poolPreviewRedeem(t, t.poolShares + 1n)).toThrow(
      SharesOutOfRangeError,
    );
  });
});

describe("the public totals a preview reads", () => {
  const coder = AbiCoder.defaultAbiCoder();
  const selector = (signature: string) => id(signature).slice(0, 10);
  const POOL = getAddress("0x" + "a1".repeat(20));
  const VAULT = toBeHex((1n << 160n) | BigInt("0x" + "c3".repeat(20)), 32);
  const TOKEN = getAddress("0x" + "c3".repeat(20));
  const totals = {
    totalAssets: 5_000_000_000n,
    totalSupply: 4_900_000_000_000_000n,
    poolShares: 4_900_000_000_000_000n,
    virtualShares: VIRTUAL_SHARES,
  };
  function node(
    getBlockNumber = async () => 91,
    totalAssets = totals.totalAssets,
  ) {
    const calls: { to: string; data: string; blockTag?: unknown }[] = [];
    const provider = {
      getBlockNumber,
      call: async (tx: { to: string; data: string; blockTag?: unknown }) => {
        calls.push(tx);
        const word = (value: bigint) => coder.encode(["uint256"], [value]);
        if (tx.data.startsWith(selector("totalShares(uint256)")))
          return word(totals.totalSupply);
        if (tx.data.startsWith(selector("aTokenOf(address)")))
          return coder.encode(["address"], [TOKEN]);
        if (tx.data.startsWith(selector("balanceOf(address)")))
          return word(totalAssets);
        throw new Error(`unexpected call ${tx.data}`);
      },
    } as unknown as Provider;
    return { provider, calls };
  }
  const READS = [
    "totalShares(uint256)",
    "aTokenOf(address)",
    "balanceOf(address)",
  ];

  it("asks only for totals every client asks for: never a user's amount", async () => {
    const { provider, calls } = node();
    const source = { provider, pool: POOL };
    const mine = 1_234_567_891_234n;
    expect(await previewRedeem(source, VAULT, mine, { blockTag: 77 })).toBe(
      poolPreviewRedeem(totals, mine),
    );
    expect(await previewDeposit(source, VAULT, 98_765n, { blockTag: 77 })).toBe(
      vaultPreviewDeposit(totals, 98_765n),
    );
    expect(
      await previewWithdraw(source, VAULT, 98_765n, { blockTag: 77 }),
    ).toBe(vaultPreviewWithdraw(totals, 98_765n));
    // One read of each public value at that block, shared by the three previews.
    expect(calls).toHaveLength(3);
    expect(new Set(calls.map((call) => call.data.slice(0, 10)))).toEqual(
      new Set(READS.map(selector)),
    );
    for (const call of calls) {
      expect(call.blockTag).toBe(77);
      for (const amount of [mine, 98_765n])
        expect(call.data.toLowerCase()).not.toContain(amount.toString(16));
    }
    // The pool's call names the position, which every client asks about alike.
    expect(
      calls.find((call) => call.to === POOL)!.data.toLowerCase(),
    ).toContain(VAULT.slice(2).toLowerCase());
  });

  it("refuses to turn an amount into shares at a rate below the launch rate", async () => {
    const price = (totalAssets: bigint) => {
      const { provider } = node(undefined, totalAssets);
      return Promise.all([
        previewDeposit({ provider, pool: POOL }, VAULT, 100_000_000n),
        previewWithdraw({ provider, pool: POOL }, VAULT, 100_000_000n),
      ]);
    };
    // 4,900 tokens of launch shares. Aave may round a little of that away, never 2% of it.
    await expect(price(4_900_000_000n)).resolves.toBeDefined();
    await expect(price(4_899_999_000n)).resolves.toBeDefined();
    await expect(price(4_800_000_000n)).rejects.toThrow(FalseRateError);
    await expect(price(98_000_000n)).rejects.toThrow(FalseRateError);
  });

  it("reads again for another block, and refuses more shares than the pool holds", async () => {
    const { provider, calls } = node();
    const source = { options: { provider, pool: POOL } };
    await vaultTotals(source, VAULT, 1);
    await vaultTotals(source, VAULT, 2);
    expect(calls).toHaveLength(6);
    await expect(
      previewRedeem(source, VAULT, totals.poolShares + 1n, { blockTag: 2 }),
    ).rejects.toThrow(SharesOutOfRangeError);
  });
});

describe("the same numbers as the CLI and the contracts", () => {
  /** The CLI's formulas, exactly as the coordinator gave them (C's anvil test checked them
   * against previewRedeem and previewDeposit, donations included). */
  const cli = {
    redeem: (t: VaultTotals, shares: bigint, offset = 6n) =>
      (shares * (t.totalAssets + 1n)) / (t.totalSupply + 10n ** offset),
    deposit: (t: VaultTotals, assets: bigint, offset = 6n) =>
      (assets * (t.totalSupply + 10n ** offset)) / (t.totalAssets + 1n),
  };
  // 1,000 USDC deposited (6 decimals, 12-decimal shares), then 37.123457 USDC donated: an
  // uneven ratio.
  const deposited = 1000_000000n * VIRTUAL_SHARES;
  const donated: VaultTotals = {
    totalAssets: 1000_000000n + 37_123457n,
    totalSupply: deposited,
    poolShares: deposited,
  };
  const fresh: VaultTotals = {
    totalAssets: 1000_000000n,
    totalSupply: deposited,
    poolShares: deposited,
  };
  it.each([
    ["one share", 1n],
    ["just under one token", VIRTUAL_SHARES - 1n],
    ["one token", VIRTUAL_SHARES],
    ["the full total", deposited],
    ["an odd amount", 123_456_789_012_345n],
  ])("redeems %s as the CLI does, before and after a donation", (_, shares) => {
    for (const t of [fresh, donated]) {
      expect(poolPreviewRedeem(t, shares)).toBe(cli.redeem(t, shares));
      expect(convertToAssets(t, shares)).toBe(cli.redeem(t, shares));
    }
  });
  it.each([
    ["one unit", 1n],
    ["just under one token", 999_999n],
    ["the full total", 1000_000000n],
    ["an odd amount", 12_345_678n],
  ])(
    "deposits %s as the CLI does, before and after a donation",
    (_, assets) => {
      for (const t of [fresh, donated])
        expect(vaultPreviewDeposit(t, assets)).toBe(cli.deposit(t, assets));
    },
  );
  it("uses the offset the vault reports", () => {
    const t = { ...donated, virtualShares: 10n ** 12n };
    expect(poolPreviewRedeem(t, deposited)).toBe(cli.redeem(t, deposited, 12n));
    expect(vaultPreviewDeposit(t, 999_999n)).toBe(
      cli.deposit(t, 999_999n, 12n),
    );
  });
  it("refuses more than the pool's accounted shares, as previewRedeem does", () => {
    expect(() => poolPreviewRedeem(donated, deposited + 1n)).toThrow(
      SharesOutOfRangeError,
    );
  });
});

describe("latest totals", () => {
  it("are read at one pinned block, not each at its own latest", async () => {
    const coder = AbiCoder.defaultAbiCoder();
    const tags = new Set<unknown>();
    const provider = {
      getBlockNumber: async () => 4242,
      call: async (tx: { to: string; data: string; blockTag?: unknown }) => {
        tags.add(tx.blockTag);
        return coder.encode(["uint256"], [1000n]);
      },
    } as unknown as Provider;
    const totals = await vaultTotals(
      { provider, pool: getAddress("0x" + "a9".repeat(20)) },
      toBeHex(BigInt("0x" + "b9".repeat(20)), 32),
    );
    expect(totals.virtualShares).toBe(1n);
    expect([...tags]).toEqual([4242]);
  });
});
