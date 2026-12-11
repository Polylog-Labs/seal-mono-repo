import type {
  AccountVault,
  Activity,
  BalanceCache,
  Config,
  TransferSummary,
} from "./types";

export function readActivityCache(
  vault: AccountVault,
  config: Config,
): Activity[] {
  const activity = readBalanceCache(vault, config)?.activity;
  if (!Array.isArray(activity)) return [];
  return activity.filter(
    (item) =>
      item &&
      typeof item.id === "string" &&
      [
        "deposit",
        "send",
        "receive",
        "reclaim",
        "withdraw",
        "combine",
        "swap",
      ].includes(item.kind) &&
      config.tokens.some((token) => token.symbol === item.token) &&
      typeof item.amount === "string" &&
      /^\d{1,78}$/.test(item.amount) &&
      (item.detail === undefined || typeof item.detail === "string") &&
      (item.swapTo === undefined ||
        config.tokens.some((token) => token.symbol === item.swapTo)) &&
      (item.received === undefined ||
        (typeof item.received === "string" &&
          /^\d{1,78}$/.test(item.received))) &&
      /^0x[\da-f]{64}$/i.test(item.txHash) &&
      Number.isSafeInteger(item.timestamp) &&
      item.timestamp > 0,
  );
}

/** Display-only cache inside the encrypted vault. Never used for spend selection or proofs. */
export function readBalanceCache(
  vault: AccountVault,
  config: Config,
): BalanceCache | undefined {
  const cache = vault.balanceCache;
  if (
    !cache ||
    cache.chainId !== config.chainId ||
    cache.deploymentId !== config.deploymentId ||
    cache.identity !== vault.keys.spendKeyHash.toString() ||
    !Number.isInteger(cache.block) ||
    cache.block < 0 ||
    !/^0x[0-9a-f]{64}$/i.test(cache.blockHash) ||
    !Number.isFinite(cache.fetchedAt) ||
    cache.fetchedAt <= 0 ||
    cache.fetchedAt > Date.now() + 30_000 ||
    !Number.isFinite(cache.chainTime) ||
    cache.chainTime <= 0 ||
    !Array.isArray(cache.tokens) ||
    cache.tokens.length !== config.tokens.length
  )
    return undefined;
  for (const expected of config.tokens) {
    const matching = cache.tokens.filter(
      (p) => p?.token?.symbol === expected.symbol,
    );
    if (matching.length !== 1) return undefined;
    const p = matching[0];
    if (
      p.token.address !== expected.address ||
      p.token.pool !== expected.pool ||
      p.token.vault !== expected.vault ||
      p.token.decimals !== expected.decimals ||
      typeof p.balance !== "bigint" ||
      p.balance < 0n ||
      typeof p.shares !== "bigint" ||
      p.shares < 0n ||
      (p.apr !== null && (!Number.isFinite(p.apr) || p.apr < 0)) ||
      !Number.isInteger(p.feeBPS) ||
      p.feeBPS < 0 ||
      p.feeBPS > 1000
    )
      return undefined;
  }
  return cache;
}

/** Cached transfers remain visible while RPC reads catch up, without spend secrets. */
export function readTransferCache(
  vault: AccountVault,
  config: Config,
): TransferSummary[] {
  const transfers = readBalanceCache(vault, config)?.transfers;
  if (!Array.isArray(transfers)) return [];
  const seen = new Set<string>();
  return transfers.filter((item) => {
    if (
      !item ||
      !config.tokens.some((token) => token.symbol === item.token) ||
      typeof item.commitment !== "bigint" ||
      item.commitment <= 0n ||
      typeof item.amount !== "bigint" ||
      item.amount < 0n ||
      !["recipient", "refund"].includes(item.role) ||
      typeof item.spent !== "boolean" ||
      ![undefined, "claimed", "reclaimed"].includes(item.settledAs) ||
      !Number.isSafeInteger(item.createdAt) ||
      item.createdAt <= 0 ||
      !Number.isSafeInteger(item.availableAt) ||
      item.availableAt < item.createdAt ||
      !/^0x[\da-f]{64}$/i.test(item.txHash) ||
      seen.has(item.commitment.toString())
    )
      return false;
    seen.add(item.commitment.toString());
    return true;
  });
}
