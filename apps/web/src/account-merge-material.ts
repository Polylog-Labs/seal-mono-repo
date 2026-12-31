import { readBalanceCache } from "./balance-cache";
import { mergeContacts } from "./contacts";
import { mergeRfqRefusals } from "./rfq-route";
import { mergeTransferRecords } from "./transfer-records";
import { mergeAccountOrigin } from "./account-origin";
import { mergeAnnouncedPayments } from "./payment-arrivals";
import { mergeSavedValuations } from "./account-valuation";
import { mergeWithdrawDestinations } from "./withdraw-destination-list";
import { mergePoolStates } from "./account-document";
import { mergeEthereumWallets } from "./ethereum-wallets";
import type { AccountVault, Config } from "./types";

const byKey = <T>(
  first: T[] | undefined,
  second: T[] | undefined,
  key: (item: T) => string,
) => [
  ...new Map(
    [...(first ?? []), ...(second ?? [])].map((x) => [key(x), x]),
  ).values(),
];
const latest = (a: number | undefined, b: number | undefined) =>
  Math.max(a ?? 0, b ?? 0) || undefined;

type AppField = (typeof import("./storage").APP_FIELDS)[number];
type AppFields = Partial<Pick<AccountVault, AppField>>;

/** A backup checks the account's words. Only these two records follow it across deployments. */
export function mergeRecoveryStatus(first: AppFields, second: AppFields) {
  return {
    recoveryVerifiedAt: latest(
      first.recoveryVerifiedAt,
      second.recoveryVerifiedAt,
    ),
    recoverySavedAt: latest(first.recoverySavedAt, second.recoverySavedAt),
  };
}

/**
 * Two copies' app records (`APP_FIELDS`), each by its own rule; where a rule keeps one value,
 * `current`'s. The return type names every field, so a new one can't go without a rule.
 * `creationBlock` is left to the callers: a vault refuses another deployment's.
 */
export function mergeAppFields(
  current: AppFields,
  restored: AppFields,
): Record<Exclude<AppField, "creationBlock">, unknown> &
  Omit<AppFields, "creationBlock" | "activity"> &
  Pick<AccountVault, "activity"> {
  return {
    contacts: mergeContacts(restored.contacts, current.contacts),
    rfqRefusals: mergeRfqRefusals(current.rfqRefusals, restored.rfqRefusals),
    announcedPayments: mergeAnnouncedPayments(
      current.announcedPayments,
      restored.announcedPayments,
    ),
    transferRecords: mergeTransferRecords(
      restored.transferRecords,
      current.transferRecords,
    ),
    lastValuation: structuredClone(
      mergeSavedValuations(current.lastValuation, restored.lastValuation),
    ),
    transactions: byKey(
      restored.transactions,
      current.transactions,
      (t) => t.intentId || t.hash,
    ),
    withdrawDestinations: mergeWithdrawDestinations(
      current.withdrawDestinations,
      restored.withdrawDestinations,
    ),
    knownRecipients: byKey(
      restored.knownRecipients,
      current.knownRecipients,
      (r) => `${r.kind}:${r.address}`,
    ),
    ...mergeRecoveryStatus(current, restored),
    ethereumWallets: mergeEthereumWallets(
      restored.ethereumWallets,
      current.ethereumWallets,
    ),
    activity: byKey(restored.activity, current.activity, (a) => a.id),
  };
}

/**
 * Two copies of one deployment's vault (docs/protocol/ACCOUNT_STATE.md#merging): a device's copy,
 * an account file's, a backup's. Never refuses and needs no history: the pool state merges by the
 * account document's rules (`mergePoolStates`), every app record by its own merge, keyed, so a
 * copy merged twice changes nothing. The result's records don't depend on which copy is `current`.
 */
export function mergeVaultMaterial(
  current: AccountVault,
  restored: AccountVault,
  config?: Config,
): AccountVault {
  if (
    current.keys.accountId === undefined ||
    restored.keys.accountId !== current.keys.accountId
  )
    throw new Error(
      "This backup belongs to a different private identity. Open the account that created it.",
    );
  if (
    (current.access === undefined) !== (restored.access === undefined) ||
    (current.access && current.access.id !== restored.access!.id)
  )
    throw new Error(
      "Account access modes do not match. Existing data was preserved.",
    );
  const sealWallet =
    current.sealWallet && restored.sealWallet
      ? mergePoolStates(current.sealWallet, restored.sealWallet)
      : structuredClone(current.sealWallet ?? restored.sealWallet);
  return {
    ...restored,
    ...current,
    sealWallet,
    ...mergeAppFields(current, restored),
    newerRecords:
      current.newerRecords || restored.newerRecords
        ? { ...restored.newerRecords, ...current.newerRecords }
        : undefined,
    ...mergeAccountOrigin(current, restored),
    // A display estimate as of a block: the newest of the two. Spending never reads it.
    balanceCache: config
      ? structuredClone(
          [
            readBalanceCache(current, config),
            readBalanceCache(restored, config),
          ]
            .filter((cache) => cache !== undefined)
            .sort((a, b) => b.fetchedAt - a.fetchedAt)[0],
        )
      : undefined,
    stateChangedAt: latest(restored.stateChangedAt, current.stateChangedAt),
    backupAt: latest(restored.backupAt, current.backupAt),
    notes: [],
  };
}
