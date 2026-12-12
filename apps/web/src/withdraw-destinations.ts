/**
 * The wallets an account withdrew to lately, offered first when it withdraws again. They are kept
 * in the account's encrypted vault: another account on the same device never sees them, and they
 * go with the account when it is removed. Reading and merging them needs no storage
 * (`withdraw-destination-list.ts`).
 */
import { isAddress } from "ethers";
import { saveVault } from "./storage";
import type { Session } from "./types";
import {
  recentWithdrawDestinations,
  withdrawDestinationList,
} from "./withdraw-destination-list";

/** Puts `address` first and saves the account, unless it is first already. */
export async function rememberWithdrawDestination(
  session: Session,
  address: string,
) {
  if (!isAddress(address)) return;
  const recent = recentWithdrawDestinations(session.vault);
  if (recent[0]?.toLowerCase() === address.toLowerCase()) return;
  session.vault.withdrawDestinations = withdrawDestinationList([
    address,
    ...recent,
  ]);
  await saveVault(session);
}
