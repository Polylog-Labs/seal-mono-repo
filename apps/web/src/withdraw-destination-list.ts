/**
 * The account's recent withdrawal wallets as plain data: read and merged without storage, so two
 * copies of an account merge (account-merge-material.ts) without the storage module.
 */
import { isAddress } from "ethers";
import type { AccountVault } from "./types";

const KEPT = 4;

/** Up to the four newest distinct addresses; a tampered or damaged copy may hold anything here. */
export function withdrawDestinationList(values: unknown): string[] {
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const value of Array.isArray(values) ? values : []) {
    if (typeof value !== "string" || !isAddress(value)) continue;
    if (seen.has(value.toLowerCase())) continue;
    seen.add(value.toLowerCase());
    kept.push(value);
  }
  return kept.slice(0, KEPT);
}

/** Newest first. */
export function recentWithdrawDestinations(
  vault: Pick<AccountVault, "withdrawDestinations">,
): string[] {
  return withdrawDestinationList(vault.withdrawDestinations);
}

/** Two copies of an account: this device's order first, then the other's. */
export function mergeWithdrawDestinations(
  current: readonly string[] | undefined,
  restored: readonly string[] | undefined,
): string[] | undefined {
  if (!current && !restored) return undefined;
  return withdrawDestinationList([
    ...withdrawDestinationList(current),
    ...withdrawDestinationList(restored),
  ]);
}
