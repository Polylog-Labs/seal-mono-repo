import { en } from "../../shared/i18n/core";

export interface OwnerBalance {
  shares: bigint;
  assets: bigint;
}
/** Balances of one owner, by position id. */
export type OwnerBalances = Record<string, OwnerBalance>;

export function totalBalances(
  main: OwnerBalances,
  others: readonly OwnerBalances[],
): OwnerBalances {
  const total: OwnerBalances = {};
  for (const owner of [main, ...others])
    for (const [id, balance] of Object.entries(owner)) {
      const prior = total[id] ?? { shares: 0n, assets: 0n };
      total[id] = {
        shares: prior.shares + balance.shares,
        assets: prior.assets + balance.assets,
      };
    }
  return total;
}

export const hasBalance = (balances: OwnerBalances | undefined) =>
  Object.values(balances ?? {}).some((b) => b.shares > 0n);

/**
 * Why an address can't come off the list now, if it can't: only an address
 * known to be empty can, so money at a removed one always means a payment.
 * No owner: it hasn't synced yet.
 */
export function removeBlocker(
  owner: { label: string; balances: OwnerBalances; error?: string } | undefined,
) {
  if (owner && hasBalance(owner.balances))
    return en`${owner.label} still holds money. Move it to your main balance first.`;
  if (!owner || owner.error)
    return en("Its balance isn’t known yet. Try again after it syncs.");
}
