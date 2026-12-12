import { expect, it } from "vitest";
import {
  readActivityCache,
  readBalanceCache,
  readTransferCache,
} from "./balance-cache";
import { valuePortfolio } from "./prices";
import { mergeVaultMaterial as mergeAccountVault } from "./storage";
import type { AccountVault, Config } from "./types";
const token = {
  symbol: "USDC" as const,
  address: "asset",
  pool: "pool",
  vault: "vault",
  decimals: 6,
};
const config = {
  chainId: 11155111,
  deploymentId: "test",
  tokens: [token],
} as Config;
function account() {
  return {
    version: 1,
    keys: { spendKeyHash: 123n, accountId: "0x" + "12".repeat(20) },
    notes: [],
    activity: [],
    balanceCache: {
      chainId: config.chainId,
      deploymentId: config.deploymentId,
      identity: "123",
      block: 100,
      blockHash: `0x${"a".repeat(64)}`,
      chainTime: 100,
      fetchedAt: Date.now(),
      tokens: [
        {
          token,
          balance: 1000000000n,
          shares: 1000000000n,
          apr: 0.05,
          feeBPS: 1000,
        },
      ],
      usdPrices: { USDC: { usd: 1, updatedAt: Date.now() - 86400000 } },
    },
  } as unknown as AccountVault;
}
it("shows saved verified activity offline without reviving unverified account activity", () => {
  const vault = account();
  const entry = {
    id: "confirmed",
    kind: "send" as const,
    token: "USDC" as const,
    amount: "100",
    timestamp: 100,
    txHash: `0x${"ab".repeat(32)}`,
  };
  vault.activity = [entry];
  expect(readActivityCache(vault, config)).toEqual([]);
  vault.balanceCache!.activity = [entry];
  expect(readActivityCache(vault, config)).toEqual([entry]);
  expect(
    readActivityCache(vault, { ...config, deploymentId: "other" }),
  ).toEqual([]);
  // Imported malformed optional swap fields must not crash offline rendering.
  vault.balanceCache!.activity = [
    entry,
    { ...entry, kind: "swap", received: "invalid" },
    { ...entry, kind: "swap", swapTo: "unknown" as never },
    { ...entry, detail: {} as never },
  ];
  expect(readActivityCache(vault, config)).toEqual([entry]);
});
it("retains confirmed transfer summaries across reload while rejecting other accounts and invalid entries", () => {
  const vault = account();
  const transfer = {
    token: "USDC" as const,
    commitment: 123n,
    role: "recipient" as const,
    createdAt: 100,
    availableAt: 604900,
    txHash: `0x${"a".repeat(64)}`,
    spent: false,
    amount: 100000000n,
  };
  vault.balanceCache!.transfers = [
    transfer,
    transfer,
    { ...transfer, commitment: 456n, amount: -1n },
  ];
  expect(readTransferCache(vault, config)).toEqual([transfer]);
  expect(
    readTransferCache(vault, { ...config, deploymentId: "other" }),
  ).toEqual([]);
  vault.keys.spendKeyHash = 456n;
  expect(readTransferCache(vault, config)).toEqual([]);
});
it("restores only the same account and deployment, including a verified zero balance", () => {
  const vault = account();
  expect(readBalanceCache(vault, config)?.tokens[0].balance).toBe(1000000000n);
  expect(readBalanceCache(vault, { ...config, chainId: 1 })).toBeUndefined();
  expect(
    readBalanceCache(vault, { ...config, deploymentId: "new" }),
  ).toBeUndefined();
  vault.keys.spendKeyHash = 456n;
  expect(readBalanceCache(vault, config)).toBeUndefined();
  vault.keys.spendKeyHash = 123n;
  vault.balanceCache!.tokens[0].balance = 0n;
  expect(readBalanceCache(vault, config)?.tokens[0].balance).toBe(0n);
});
it("rejects malformed, future, duplicated and mismatched positions", () => {
  for (const mutate of [
    (v: AccountVault) => {
      v.balanceCache!.tokens[0].balance = -1n;
    },
    (v: AccountVault) => {
      v.balanceCache!.tokens[0].apr = NaN;
    },
    (v: AccountVault) => {
      v.balanceCache!.fetchedAt = Date.now() + 60000;
    },
    (v: AccountVault) => {
      v.balanceCache!.tokens.push(v.balanceCache!.tokens[0]);
    },
    (v: AccountVault) => {
      v.balanceCache!.tokens[0].token = { ...token, vault: "other" } as never;
    },
  ]) {
    const vault = account();
    mutate(vault);
    expect(readBalanceCache(vault, config)).toBeUndefined();
  }
});
it("saved prices require display-only opt-in, expire, and never fabricate absent prices", () => {
  const cache = account().balanceCache!;
  expect(valuePortfolio(cache.tokens, cache.usdPrices!).complete).toBe(false);
  expect(
    valuePortfolio(cache.tokens, cache.usdPrices!, Date.now(), true).complete,
  ).toBe(false);
  cache.usdPrices!.USDC!.updatedAt = Date.now() - 15 * 60_000;
  expect(
    valuePortfolio(cache.tokens, cache.usdPrices!, Date.now(), true).totalUsd,
  ).toBe(1000);
  expect(valuePortfolio(cache.tokens, {}, Date.now(), true).complete).toBe(
    false,
  );
});
it("restores the latest valid display snapshot immediately without inventing merged balances", () => {
  const current = account(),
    restored = account();
  current.balanceCache!.fetchedAt -= 60000;
  restored.balanceCache!.tokens[0].balance = 2000000000n;
  const merged = mergeAccountVault(current, restored, config);
  expect(readBalanceCache(merged, config)?.tokens[0].balance).toBe(2000000000n);
  expect(merged.balanceCache).not.toBe(restored.balanceCache);
  expect(merged.balanceCache?.usdPrices).toEqual(
    restored.balanceCache?.usdPrices,
  );
  restored.balanceCache!.identity = "different-account";
  expect(mergeAccountVault(current, restored, config).balanceCache).toEqual(
    current.balanceCache,
  );
  expect(
    mergeAccountVault(current, restored, { ...config, chainId: 1 })
      .balanceCache,
  ).toBeUndefined();
});
