import { mergeAppFields, mergeVaultMaterial } from "./account-merge-material";
export { mergeVaultMaterial } from "./account-merge-material";
import {
  AccountChangedError,
  claimAccountSequence,
  readAccountRecord,
  readAccountSequence,
  readAccountStorage,
  writeAccountStorage,
} from "./account-storage";
import { validateAccountAccess } from "./account-mode";
import { validateContacts } from "./contacts";
import { isLegacyPaymentAddress, parsePaymentAddress } from "./files";
import {
  createRootPhrase,
  phraseFromEntropy,
  vaultKeysFromPhrase,
} from "./account-root";
import { validateTransferRecords } from "./transfer-records";
import { earlierCreationBlock, validateAccountOrigin } from "./account-origin";
import { readSavedValuation } from "./account-valuation";
import type { Signer } from "ethers";
import type { AccountVault, Config, Session } from "./types";
import {
  MAX_ACCOUNT_BYTES,
  base64ToBytes,
  bytesToBase64,
  decode,
  encode,
  parse,
  stringify,
  type Json,
} from "./account-codec";
export { stringify } from "./account-codec";
import {
  UnsupportedAccountFormatError,
  STACK,
  isUnsupportedAccountFormat,
} from "./account-file";
import {
  encodePoolEntry,
  poolKey,
  readPoolEntry,
  type PoolEntry,
} from "./account-document";
import {
  emptyPositionWalletState,
  type LeaveOutRecord,
} from "@seal-pool/sdk/stark";
import {
  accountStorageKey,
  readRememberedKey,
  deviceGeneration,
  savedIdentityAccounts,
  rememberDevice,
  isDeviceRemembered,
} from "./device-unlock";
import { rememberAccount } from "./account-access";
import { readSchedule } from "./auto-collect";
import { readBatchSlots } from "./batch-settlement";
import { readEthereumWallets } from "./ethereum-wallets";
import {
  compactPoolState,
  leaveOutOrder,
  withoutReceived,
} from "./account-compaction";
import { en } from "../../shared/i18n/core";

/**
 * A device vault: this browser's copy of one deployment of an account, encrypted under the vault
 * key `K("seal.root|vault")` (docs/protocol/ACCOUNT_STATE.md#device-vault):
 *
 *   { "format": "seal-account-vault", "stack": "hash-based", "iv": <base64>, "ciphertext": <base64> }
 *   additional data = UTF-8 "seal-account-vault|hash-based"
 *
 * The plaintext is the account encoding (account-codec.ts) of
 *
 *   { stack, root, pool?, access?, createdAt?, <app records>, <device projections> }
 *
 * `root` is the 32 bytes of entropy behind the 24 words: every key is derived from it when the
 * vault opens, and none is saved. `pool` is this deployment's entry of the account document
 * (account-document.ts) without its app records, which sit beside it (`APP_FIELDS`). The last saved
 * valuation is among them, so a restore on a new device shows its USD figure at once. The device
 * projections (`DEVICE_FIELDS`) are display estimates, timestamps and this device's collection plan,
 * never exported.
 *
 * A vault with an unsupported format (`seal-account-vault` with a `version`) is refused, never migrated.
 */
export const VAULT_FORMAT = "seal-account-vault";
const VAULT_AAD = new TextEncoder().encode(`${VAULT_FORMAT}|${STACK}`);

/**
 * The web app's records kept in a vault and carried in the account document's `app` part. A new
 * record joins this list and gets a merge rule in account-merge-material.ts.
 */
export const APP_FIELDS = [
  "creationBlock",
  "contacts",
  "activity",
  "transferRecords",
  "rfqRefusals",
  "announcedPayments",
  "recoveryVerifiedAt",
  "recoverySavedAt",
  "withdrawDestinations",
  "knownRecipients",
  "transactions",
  "lastValuation",
  "ethereumWallets",
] as const satisfies readonly (keyof AccountVault)[];
/** Kept by this device only: its access, and display estimates and timestamps. */
const DEVICE_FIELDS = [
  "access",
  "createdAt",
  "balanceCache",
  "backupAt",
  "stateChangedAt",
  "autoCollect",
  "batchSlots",
] as const satisfies readonly (keyof AccountVault)[];

/** Every field a vault saves beside its root and pool state. */
const SAVED_FIELDS = [
  ...DEVICE_FIELDS,
  ...APP_FIELDS,
  "newerRecords",
] as const satisfies readonly (keyof AccountVault)[];

/** The account's 24 words, from an open vault. */
export function vaultWords(vault: Pick<AccountVault, "keys">) {
  const root = vault.keys.root;
  if (!(root instanceof Uint8Array) || root.length !== 32)
    throw new Error("This account has no recovery words.");
  return phraseFromEntropy(root);
}

/** The vault fields of a copy's app records: those this version doesn't know go to `newerRecords`. */
function readAppRecords(app: Record<string, unknown>): Partial<AccountVault> {
  const isKnown = ([field]: [string, unknown]) =>
    (APP_FIELDS as readonly string[]).includes(field);
  const records = Object.entries(app);
  const newer = records.filter((record) => !isKnown(record));
  return {
    ...Object.fromEntries(records.filter(isKnown)),
    ...(newer.length ? { newerRecords: Object.fromEntries(newer) } : {}),
  };
}

/** A vault's app records, as the account document carries them. */
export function appRecords(vault: AccountVault): Json | undefined {
  const app: Record<string, unknown> = { ...vault.newerRecords };
  for (const field of APP_FIELDS)
    if (vault[field] !== undefined) app[field] = vault[field];
  return Object.keys(app).length ? encode(app) : undefined;
}

/**
 * Two copies' app records as the account document carries them, each record by its own rule
 * (`mergeAppFields`). A record this version doesn't know is kept as it is, for a version that does.
 */
export function mergeAppRecords(
  a: Json | undefined,
  b: Json | undefined,
): Json | undefined {
  if (a === undefined || b === undefined) return a ?? b;
  const x = decode<Partial<AccountVault>>(a);
  const y = decode<Partial<AccountVault>>(b);
  const known = {
    ...mergeAppFields(x, y),
    creationBlock: earlierCreationBlock(x.creationBlock, y.creationBlock),
  };
  const merged: Record<string, unknown> = { ...y, ...x };
  for (const [field, value] of Object.entries(known))
    if (field in merged) merged[field] = value;
  return encode(merged);
}

/**
 * This deployment's entry of the account document: its pool state and app records. None while the
 * vault holds no pool state and its deployment names no pool.
 */
export function poolEntryOf(
  vault: AccountVault,
  deployment: string,
  pool?: { chainId: number | string; pool: string },
): PoolEntry | undefined {
  const chainId =
    vault.sealWallet?.chainId ?? (pool ? String(pool.chainId) : undefined);
  const address = (vault.sealWallet?.pool ?? pool?.pool)?.toLowerCase();
  if (!chainId || !address) return undefined;
  const app = appRecords(vault);
  return {
    chainId: String(BigInt(chainId)),
    pool: address,
    deployment,
    state: structuredClone(
      vault.sealWallet ?? emptyPositionWalletState(BigInt(chainId), address),
    ),
    ...(app === undefined ? {} : { app }),
  };
}

/**
 * Moves the vault's pool state aside when it is another pool's than `pool`: the deployment's pool
 * was deployed again at a new address (a fork's restart does this). The state goes to the account's
 * registry as that pool's entry, without a deployment, so no deployment absorbs it again but an
 * export carries it; then the vault holds an empty state of `pool`, which the words and the chain
 * rebuild. The registry is written before the vault lets go of the state, so nothing is dropped.
 * The vault's app records stay where they are. Returns the `poolKey` of the state moved aside.
 */
export async function setAsideOtherPool(
  vault: AccountVault,
  address: string,
  key: CryptoKey,
  pool: { chainId: number | string | bigint; pool: string },
  guard?: () => void,
): Promise<string | undefined> {
  const held = vault.sealWallet;
  if (
    !held ||
    poolKey(held.chainId, held.pool) === poolKey(pool.chainId, pool.pool)
  )
    return undefined;
  const registry = await import("./multichain-account");
  await registry.retainRegistryEntries(
    address,
    key,
    [
      {
        chainId: String(BigInt(held.chainId)),
        pool: held.pool.toLowerCase(),
        state: structuredClone(held),
      },
    ],
    guard,
  );
  // A wallet that saved meanwhile wrote this pool's state: it is kept.
  if (vault.sealWallet === held)
    vault.sealWallet = emptyPositionWalletState(
      BigInt(pool.chainId),
      pool.pool,
    );
  return poolKey(held.chainId, held.pool);
}

/**
 * `setAsideOtherPool` for an open account, saved at once. A registry entry of the pool moved aside
 * that the vault took in on opening is then not dropped by the save.
 */
export async function setAsideSessionPool(
  session: Session,
  pool: { chainId: number | string | bigint; pool: string },
) {
  assertUnlocked(session);
  const moved = await setAsideOtherPool(
    session.vault,
    session.address,
    session.encryptionKey,
    pool,
    () => assertUnlocked(session),
  );
  if (!moved) return;
  if (absorbedEntries.get(session) === moved) absorbedEntries.delete(session);
  await saveVault(session);
}

/** A vault holding what `entry` holds for this account, keyed by `like`'s keys and access. */
export function vaultOfEntry(
  like: Pick<AccountVault, "keys" | "access" | "createdAt">,
  entry: PoolEntry,
): AccountVault {
  const app = (entry.app ? decode(entry.app) : {}) as Record<string, unknown>;
  const vault = {
    ...readAppRecords(app),
    version: 1,
    keyFormat: 1,
    keys: like.keys,
    access: like.access,
    createdAt: like.createdAt,
    notes: [],
    activity: (app.activity as AccountVault["activity"]) ?? [],
    sealWallet: entry.state,
  } as AccountVault;
  return vault;
}

/**
 * What a vault saves: its root, pool state, app records and device projections. `leftOut` lists
 * the payments others made whose records a vault short of room leaves out (`roomyVault`).
 */
function persistedVault(
  vault: AccountVault,
  leftOut: readonly LeaveOutRecord[] = [],
) {
  const saved: Record<string, unknown> = {
    stack: STACK,
    root: vault.keys.root,
  };
  // Records that are final and needed for nothing stay out (account-compaction.ts).
  if (vault.sealWallet)
    saved.pool = encodePoolEntry({
      chainId: vault.sealWallet.chainId,
      pool: vault.sealWallet.pool,
      state: withoutReceived(
        compactPoolState(vault.sealWallet),
        new Set(leftOut.map((record) => record.cm.toLowerCase())),
      ),
    });
  for (const field of SAVED_FIELDS)
    if (vault[field] !== undefined) saved[field] = vault[field];
  if (leftOut.length) Object.assign(saved, appRecordsLeftOut(vault, leftOut));
  return saved;
}

/**
 * The app records of a vault short of room, without what names only the payments of `leftOut`:
 * their announcement (`announcedPayments`), the history row of a direct payment's arrival, and
 * the plans to collect them (`autoCollect`, by their leaves' nullifiers). Other plans stay: one
 * that classes a payment as too small to collect is what lets a later save leave it out.
 */
function appRecordsLeftOut(
  vault: AccountVault,
  leftOut: readonly LeaveOutRecord[],
) {
  const decimal = new Set(
    leftOut.map((record) => BigInt(record.cm).toString()),
  );
  const named = (key: string) => decimal.has(key.split("@")[0]);
  const plans = new Set(
    leftOut.flatMap((record) =>
      record.nullifiers.map((nf) => nf.toLowerCase()),
    ),
  );
  const out: Partial<AccountVault> = {
    activity: vault.activity.filter(
      (item) => !(item.id.startsWith("arrival:") && named(item.id.slice(8))),
    ),
  };
  if (vault.announcedPayments)
    out.announcedPayments = vault.announcedPayments.filter(
      (key) => !named(key),
    );
  if (vault.autoCollect)
    out.autoCollect = Object.fromEntries(
      Object.entries(vault.autoCollect).filter(
        ([nf]) => !plans.has(nf.toLowerCase()),
      ),
    );
  return out;
}

/** Derive keys on unlock. A read-back during a save already has them. */
async function openedVault(
  saved: unknown,
  currentKeys?: AccountVault["keys"],
): Promise<AccountVault> {
  const record = savedRecord(saved);
  const keys =
    currentKeys ??
    (await vaultKeysFromPhrase(phraseFromEntropy(record.root as Uint8Array)))
      .keys;
  return vaultOfRecord(record, keys);
}

/** A saved vault's fields, checked for what a vault may hold. */
function savedRecord(saved: unknown) {
  if (!saved || typeof saved !== "object" || Array.isArray(saved))
    throw new Error("Invalid account");
  const record = saved as Record<string, unknown>;
  const allowed = ["stack", "root", "pool", ...SAVED_FIELDS];
  if (
    record.stack !== STACK ||
    Object.keys(record).some((key) => !allowed.includes(key)) ||
    !(record.root instanceof Uint8Array) ||
    record.root.length !== 32
  )
    throw new Error("Invalid account");
  return record;
}

/** The vault a saved record holds, with the keys its root derives. */
function vaultOfRecord(
  record: Record<string, unknown>,
  keys: AccountVault["keys"],
): AccountVault {
  const { stack: _stack, root: _root, pool, newerRecords, ...rest } = record;
  const vault = {
    // Sorted again: an app update may know a record the version that saved it didn't.
    ...readAppRecords((newerRecords ?? {}) as Record<string, unknown>),
    ...rest,
    version: 1,
    keyFormat: 1,
    keys,
    notes: [],
    activity: (rest.activity as AccountVault["activity"]) ?? [],
  } as AccountVault;
  if (pool !== undefined) {
    const entry = readPoolEntry(pool);
    if (entry.app !== undefined) throw new Error("Invalid account");
    vault.sealWallet = entry.state;
  }
  return vault;
}

/** A new, empty vault for the account of `keys`. */
export function newVault(
  keys: AccountVault["keys"],
  fields: Pick<AccountVault, "access" | "createdAt"> = {},
): AccountVault {
  return {
    version: 1,
    keyFormat: 1,
    keys,
    ...fields,
    notes: [],
    activity: [],
    contacts: [],
  };
}

async function localEncryptionKey(recoveryKey: Uint8Array) {
  return crypto.subtle.importKey(
    "raw",
    new Uint8Array(recoveryKey),
    "AES-GCM",
    false,
    ["encrypt", "decrypt"],
  );
}

const activeSessions = new Set<Session>();
const releasingLocks: Map<string, Promise<void>> = import.meta.hot?.data
  .releasingLocks || new Map();
if (import.meta.hot) {
  import.meta.hot.dispose((data) => {
    data.releasingLocks = releasingLocks;
    for (const session of activeSessions) session.releaseLock?.();
  });
}
export async function accountLockReleased(storageKey: string) {
  await releasingLocks.get(storageKey);
}
export function isAccountSaving(storageKey: string) {
  return writes.has(storageKey);
}
/** Web Locks, which every account lock needs: a browser without them can't keep two tabs apart. */
export function accountLocks(): LockManager {
  if (!navigator.locks)
    throw new Error(
      "This browser cannot safely lock private account storage. Use a current desktop or mobile browser.",
    );
  return navigator.locks;
}
/**
 * The account's lock, held while a session is open. `lost` settles if another tab takes it over
 * (`breakAccountLock`) before this one releases it.
 */
type AccountLock = (() => void) & { lost: Promise<void> };
async function acquireAccountLock(storageKey: string): Promise<AccountLock> {
  const locks = accountLocks();
  await releasingLocks.get(storageKey);
  let granted = false;
  let released = false;
  let markLost!: () => void;
  const lost = new Promise<void>((resolve) => {
    markLost = resolve;
  });
  return new Promise((resolve, reject) => {
    const request = locks.request(
      storageKey,
      { ifAvailable: true },
      async (lock) => {
        if (!lock) {
          reject(new Error("This account is open in another tab."));
          return;
        }
        granted = true;
        await new Promise<void>((release) =>
          resolve(
            Object.assign(
              () => {
                released = true;
                const finished = request.catch(() => {});
                releasingLocks.set(storageKey, finished);
                void finished.then(() => {
                  if (releasingLocks.get(storageKey) === finished)
                    releasingLocks.delete(storageKey);
                });
                release();
              },
              { lost },
            ),
          ),
        );
      },
    );
    void request.catch((error) => {
      // Granted, then refused before this page let go: another tab took the lock over.
      if (granted && !released) markLost();
      reject(error);
    });
  });
}

const lockLostListeners = new Set<(session: Session) => void>();
/** Another tab took the account over: no write from here may land after its own. */
function loseSession(session: Session) {
  if (session.locked) return;
  session.locked = true;
  session.signer = undefined;
  session.fundingSigner = undefined;
  activeSessions.delete(session);
  for (const listener of lockLostListeners) listener(session);
}
/**
 * The sequence number of each session's record as it last read or wrote it (account-storage.ts):
 * a save commits only over that number, so a session that missed another tab's save can't undo it.
 */
const sequences = new WeakMap<Session, number>();
/**
 * Reads the record at `storageKey` under the account's lock and claims it: its sequence number
 * moves on, so a tab that read it before, and still thinks it holds the lock (frozen, then
 * resumed), can no longer save over it. A save that slips in between the read and the claim
 * is read again.
 */
async function readAndClaim(storageKey: string, read = readAccountStorage) {
  for (let attempt = 1; ; attempt++) {
    // The number first: a save after it shows as a changed number, never as a missed save.
    const sequence = await readAccountSequence(storageKey);
    const saved = await read(storageKey);
    try {
      return {
        saved,
        sequence: await claimAccountSequence(storageKey, sequence),
      };
    } catch (error) {
      if (!(error instanceof AccountChangedError) || attempt === 3) throw error;
    }
  }
}
/** Called when another tab takes over a session's lock; the session is already locked by then. */
export function onAccountLockLost(listener: (session: Session) => void) {
  lockLostListeners.add(listener);
  return () => {
    lockLostListeners.delete(listener);
  };
}

/**
 * Frees an account's lock from whoever holds it, for "Open in this tab" after the holder was asked
 * to let go and didn't: a tab the browser froze or suspended in the background (phones do this),
 * or a hold its page lost track of. The holder is told (its lock's `lost`): it stops saving, since
 * every write checks its lock first, and says the account is open in another tab.
 */
export async function breakAccountLock(storageKey: string) {
  if (!navigator.locks) return;
  const { held = [] } = await navigator.locks.query();
  if (!held.some((lock) => lock.name === storageKey)) return;
  await navigator.locks.request(storageKey, { steal: true }, async () => {});
}
async function accountSession(
  address: string,
  name: string,
  storageKey: string,
  encryptionKey: CryptoKey,
  vault: AccountVault,
  release: AccountLock,
  sequence: number,
  signer?: Signer,
): Promise<Session> {
  const generation = deviceGeneration(storageKey);
  const session: Session = {
    address,
    name,
    signer,
    storageKey,
    encryptionKey,
    vault,
    accountEpoch: 0,
    locked: false,
    deviceGeneration: generation,
    releaseLock: () => {
      session.locked = true;
      session.signer = undefined;
      session.fundingSigner = undefined;
      activeSessions.delete(session);
      const pending = writes.get(storageKey);
      if (pending) {
        const finished = pending.catch(() => {}).then(release);
        releasingLocks.set(storageKey, finished);
        void finished.then(() => {
          if (releasingLocks.get(storageKey) === finished)
            releasingLocks.delete(storageKey);
        });
      } else release();
    },
  };
  activeSessions.add(session);
  sequences.set(session, sequence);
  void release.lost.then(() => loseSession(session));
  return session;
}

/** Opens local account data without a wallet, RPC or signature. New deployment vaults reuse only verified identity keys. */
export async function openSavedAccount(
  config: Config,
  address: string,
  name = "My account",
): Promise<Session> {
  const storageKey = accountStorageKey(config, address);
  const generation = deviceGeneration(storageKey);
  const release = await acquireAccountLock(storageKey);
  try {
    let key = await readRememberedKey(storageKey);
    let source: AccountVault | undefined;
    // Reuse an established identity only after decrypting its source vault. Never copy records
    // into another deployment.
    if (!key)
      for (const candidate of savedIdentityAccounts(storageKey)) {
        const candidateKey = await readRememberedKey(candidate);
        if (!candidateKey) continue;
        const stored = await readAccountStorage(candidate);
        if (!stored) continue;
        source = await decryptVault(stored, candidateKey);
        key = candidateKey;
        break;
      }
    if (!key)
      throw new Error(
        "Saved access is unavailable. Restore this account using its recovery method.",
      );
    const { saved, sequence } = await readAndClaim(storageKey);
    if (!saved && (!source || isDeviceRemembered(storageKey)))
      throw new Error(
        "Account state is missing. Restore your encrypted account backup.",
      );
    let vault: AccountVault;
    try {
      vault = saved
        ? await decryptVault(saved, key)
        : newVault(source!.keys, {
            access: source!.access,
            createdAt: source!.createdAt,
          });
      if (source && vault.keys.accountId !== source.keys.accountId)
        throw new Error("Saved account identity differs.");
    } catch (error) {
      if (error instanceof UnsupportedAccountFormatError) throw error;
      throw new Error(
        "The saved account could not be opened. Its encrypted data and device key have been preserved. Restore a compatible backup or recover access explicitly.",
      );
    }
    if (deviceGeneration(storageKey) !== generation)
      throw new Error("Device access was revoked while opening this account.");
    // Private accounts never open from a device-held key: their device password only.
    if (vault.access)
      throw new Error("Unlock this account with its device password.");
    const session = await accountSession(
      address,
      name,
      storageKey,
      key,
      vault,
      release,
      sequence,
    );
    try {
      await saveVault(session);
      if (source && !(await rememberDevice(session)))
        throw new Error(
          "Device access was revoked while opening this account.",
        );
      rememberAccount(config, session);
      return session;
    } catch (error) {
      session.releaseLock?.();
      throw error;
    }
  } catch (error) {
    release();
    throw error;
  }
}

/** Named Anvil personas keep independent accounts, each from its own random words. */
export async function openLocalPersona(
  signer: Signer,
  name: string,
  config: Config,
): Promise<Session> {
  if (!config.local)
    throw new Error("Named accounts require a local test chain.");
  const address = await signer.getAddress();
  const storageKey = accountStorageKey(config, address);
  if (await readRememberedKey(storageKey)) {
    const session = await openSavedAccount(config, address, name);
    session.signer = signer;
    return session;
  }
  const release = await acquireAccountLock(storageKey);
  try {
    const { saved, sequence } = await readAndClaim(storageKey);
    if (saved)
      throw new Error("Restore this account from an encrypted backup.");
    const { keys } = await vaultKeysFromPhrase(createRootPhrase());
    const vault = newVault(keys, { createdAt: Date.now() });
    const session = await accountSession(
      address,
      name,
      storageKey,
      await localEncryptionKey(keys.recoveryKey),
      vault,
      release,
      sequence,
      signer,
    );
    try {
      await saveVault(session);
      if (!(await rememberDevice(session)))
        throw new Error("Device access changed while opening this account.");
      rememberAccount(config, session);
      return session;
    } catch (error) {
      session.releaseLock?.();
      throw error;
    }
  } catch (error) {
    release();
    throw error;
  }
}

/**
 * Opens a private account under the same lock and merge rules as every other account. `key` is
 * the account's vault key. This deployment's saved vault is merged into `initial`, and so is the
 * copy of this deployment a restore left in the registry (multichain-account.ts).
 */
export async function openIndependentAccount(
  config: Config,
  initial: AccountVault,
  key: CryptoKey,
  readStored = readAccountStorage,
): Promise<Session> {
  validateAccountAccess(initial);
  if (!initial.access) throw new Error("A private account is required.");
  const address = initial.access.id;
  const storageKey = accountStorageKey(config, address);
  const generation = deviceGeneration(storageKey);
  const release = await acquireAccountLock(storageKey);
  try {
    let vault = structuredClone(initial);
    const { saved, sequence } = await readAndClaim(storageKey, readStored);
    const savedVault = saved ? await decryptVault(saved, key) : undefined;
    if (savedVault) vault = mergeAccountVault(vault, savedVault, config);
    const registry = await import("./multichain-account");
    // The deployment's pool: its state starts empty, so the app's records have an entry to go in.
    // A state of another pool (the deployment's pool was deployed again) goes to the registry.
    const pool = registry.deploymentPool(config);
    if (pool) await setAsideOtherPool(vault, address, key, pool);
    const absorbed = await registry.absorbRegistryCopy(
      config,
      address,
      key,
      vault,
    );
    vault = absorbed.vault;
    if (!vault.sealWallet && pool)
      vault.sealWallet = emptyPositionWalletState(
        BigInt(pool.chainId),
        pool.pool,
      );
    if (deviceGeneration(storageKey) !== generation)
      throw new Error("Device access changed during account opening.");
    const session = await accountSession(
      address,
      initial.access.name,
      storageKey,
      key,
      vault,
      release,
      sequence,
    );
    if (absorbed.entry) absorbedEntries.set(session, absorbed.entry);
    if (saved) savedBytes.set(session, saved.length);
    return session;
  } catch (error) {
    release();
    throw error;
  }
}
// Send history names a checksummed recipient in the SEAL address format, or the address an
// earlier version saved, kept as it is.
function validateActivityRecipients(vault: AccountVault) {
  for (const activity of vault.activity)
    if (activity.recipient !== undefined)
      try {
        if (typeof activity.recipient !== "string") throw new Error();
        if (!isLegacyPaymentAddress(activity.recipient))
          parsePaymentAddress(activity.recipient);
      } catch (error) {
        throw new Error(
          `Invalid recipient in account history. ${(error as Error).message}`,
        );
      }
}
/**
 * What the vault saves, checked with the reader that opens it: a record the reader refuses fails
 * this save and the last good copy stays, instead of replacing it with one that can't be opened.
 * Past its headroom, records of payments others made that `order` proves collected, or that the
 * app classed as too small to collect, may leave it (`roomyVault`).
 */
function readableVault(vault: AccountVault, order?: LeaveOutOrder) {
  let plaintext = stringify(persistedVault(vault));
  const line = MAX_ACCOUNT_BYTES - ACCOUNT_HEADROOM_BYTES;
  // A plaintext character is at most 3 bytes, which the envelope writes in 4 characters.
  if (
    vault.sealWallet &&
    plaintext.length * 4 + 256 > line &&
    envelopeLength(plaintext) > line
  )
    plaintext = roomyVault(vault, plaintext, order);
  try {
    checkVault(vaultOfRecord(savedRecord(parse(plaintext)), vault.keys));
  } catch (cause) {
    throw new Error(
      "The account holds a record it couldn't read back, so nothing was saved. The last saved copy is unchanged.",
      { cause },
    );
  }
  return plaintext;
}

/**
 * The plaintext of `vault`, whose envelope passes the headroom line (`ACCOUNT_HEADROOM_BYTES`),
 * with records of payments others made left out until it is back under the line: first those
 * `order` proves a confirmed log spent at every leaf (collected, or taken back by their payer),
 * then unspent ones the app classed as too small to collect (`leaveOutOrder`). No other unspent
 * payment goes, nor one an order, RFQ leg or action in flight holds, and without `order` (no
 * wallet has saved in this session, it has no view yet, or `order` throws) nothing goes. When all
 * of those would still leave it past the line, as few go as bring it under MAX_ACCOUNT_BYTES, and
 * past that the save fails (`VaultSizeError`) and the last good copy stays. The open account keeps
 * every record. A collected payment's record is needed for nothing; one too small to collect comes
 * back from its memo at a restore while a relayer keeps it, or from its payment file.
 */
function roomyVault(
  vault: AccountVault,
  plaintext: string,
  order?: LeaveOutOrder,
) {
  const line = MAX_ACCOUNT_BYTES - ACCOUNT_HEADROOM_BYTES;
  const state = compactPoolState(vault.sealWallet!);
  let records: readonly LeaveOutRecord[] | undefined;
  try {
    records = order?.();
  } catch {
    // Nothing proven collected or classed: nothing leaves.
  }
  const ranked = leaveOutOrder(state, vault.autoCollect, records);
  if (!ranked.length) return plaintext;
  // What each payment's records take in the plaintext, in UTF-8 bytes with a separator.
  const bytes = (value: unknown) =>
    new TextEncoder().encode(stringify(value)).length + 1;
  const lower = (text: string) => text.toLowerCase();
  const cost = new Map<string, number>();
  const add = (cm: string | undefined, size: number) => {
    if (cm !== undefined) cost.set(cm, (cost.get(cm) ?? 0) + size);
  };
  const ranks = new Set(ranked.map((record) => lower(record.cm)));
  for (const note of state.notes)
    if (
      (note.source === "received" || note.source === "direct") &&
      ranks.has(lower(note.cm))
    )
      add(lower(note.cm), bytes(note));
  for (const payment of state.announced)
    if (ranks.has(lower(payment.cm))) add(lower(payment.cm), bytes(payment));
  const byDecimal = new Map(
    ranked.map((record) => [BigInt(record.cm).toString(), lower(record.cm)]),
  );
  const owner = (key: string) => byDecimal.get(key.split("@")[0]);
  for (const key of vault.announcedPayments ?? []) add(owner(key), bytes(key));
  for (const item of vault.activity)
    if (item.id.startsWith("arrival:"))
      add(owner(item.id.slice(8)), bytes(item));
  const byNullifier = new Map(
    ranked.flatMap((record) =>
      record.nullifiers.map((nf) => [lower(nf), lower(record.cm)] as const),
    ),
  );
  for (const [nf, plan] of Object.entries(vault.autoCollect ?? {}))
    add(byNullifier.get(lower(nf)), bytes(nf) + bytes(plan));
  const all = ranked.reduce(
    (sum, record) => sum + (cost.get(lower(record.cm)) ?? 0),
    0,
  );
  const size = envelopeLength(plaintext);
  const limit =
    size - Math.floor((all * 4) / 3) <= line ? line : MAX_ACCOUNT_BYTES;
  if (size <= limit) return plaintext;
  // The envelope holds 4 characters for every 3 bytes.
  const over = (envelope: number) => Math.ceil(((envelope - limit) * 3) / 4);
  const leftOut: LeaveOutRecord[] = [];
  let freed = 0;
  let wanted = over(size) + 64;
  for (let at = 0; ; ) {
    while (at < ranked.length && freed < wanted) {
      leftOut.push(ranked[at]);
      freed += cost.get(lower(ranked[at].cm)) ?? 0;
      at++;
    }
    const text = stringify(persistedVault(vault, leftOut));
    const next = envelopeLength(text);
    if (next <= limit || at >= ranked.length) return text;
    wanted = freed + over(next) + 64;
  }
}

/** The length of a vault envelope around `plaintext`: base64 of its UTF-8 bytes and GCM tag. */
function envelopeLength(plaintext: string) {
  const bytes = new TextEncoder().encode(plaintext).length + 16;
  return JSON.stringify({
    format: VAULT_FORMAT,
    stack: STACK,
    iv: "A".repeat(16),
    ciphertext: "A".repeat(4 * Math.ceil(bytes / 3)),
  }).length;
}

/**
 * Throws as `saveVault` would for `source`, and writes nothing: a record its reader refuses, or a
 * vault over MAX_ACCOUNT_BYTES. Synchronous, so a merge is checked and put in place
 * (`replaceVault`) with nothing awaited in between.
 */
export function assertSavable(source: AccountVault) {
  if (envelopeLength(assertReadable(source)) > MAX_ACCOUNT_BYTES)
    throw new VaultSizeError();
}
/** Throws for a record its own reader refuses; else what `source` saves, as plaintext. */
export function assertReadable(source: AccountVault) {
  const vault = structuredClone(source);
  validateVaultRecords(vault);
  return readableVault(vault);
}
/**
 * The envelope that saves `source`. `order` lists the records of payments others made that a
 * vault past its headroom may leave out (`roomyVault`).
 */
export async function encryptVault(
  source: AccountVault,
  key: CryptoKey,
  order?: LeaveOutOrder,
) {
  // Later edits must not change what gets encrypted.
  const vault = structuredClone(source);
  validateVaultRecords(vault);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: VAULT_AAD },
    key,
    new TextEncoder().encode(readableVault(vault, order)),
  );
  const encrypted = JSON.stringify({
    format: VAULT_FORMAT,
    stack: STACK,
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
  });
  if (encrypted.length > MAX_ACCOUNT_BYTES) throw new VaultSizeError();
  return encrypted;
}

/** A vault whose envelope would pass MAX_ACCOUNT_BYTES: nothing was written. */
export class VaultSizeError extends Error {
  constructor() {
    super(
      "This account is larger than a saved account can hold. The previous copy remains saved.",
    );
    this.name = "VaultSizeError";
  }
}

/**
 * Room a saved vault keeps below MAX_ACCOUNT_BYTES for what must always save: an order's
 * cancellation, a withdrawal, a claim, a sync. An action in flight holds its proof (about 200 KB
 * saved) until it lands, so this fits several at once.
 */
export const ACCOUNT_HEADROOM_BYTES = 1_000_000;

/** A new payment, order or swap refused because the saved account is within its headroom. */
export class AccountNearlyFullError extends Error {
  constructor() {
    super(
      en(
        "This account is nearly as large as a saved account can be, so new payments, swaps and orders are paused. Cancelling orders and withdrawing still work, and finished records leave the account after 30 days.",
      ),
    );
    this.name = "AccountNearlyFullError";
  }
}

/**
 * The records of payments others made that a vault past its headroom may leave out, as its pool
 * wallet lists them (`PositionWallet.leaveOut`): undefined before the wallet's first sync.
 */
export type LeaveOutOrder = () => readonly LeaveOutRecord[] | undefined;
/** Each session's, from its pool wallet's last save. */
const leaveOutOrders = new WeakMap<Session, LeaveOutOrder>();
/** Keeps `order` for `session`'s next saves (`roomyVault`). */
export function keepLeaveOutOrder(session: Session, order: LeaveOutOrder) {
  leaveOutOrders.set(session, order);
}

/** The size of each session's last saved vault, for its headroom (`ACCOUNT_HEADROOM_BYTES`). */
const savedBytes = new WeakMap<Session, number>();
/** The size of the vault `session` last saved or opened, if known. */
export const savedVaultBytes = (session: Session) => savedBytes.get(session);
/** Whether `session`'s saved vault is within its headroom: only what must always save goes in. */
export const withinHeadroom = (session: Session) =>
  (savedBytes.get(session) ?? 0) > MAX_ACCOUNT_BYTES - ACCOUNT_HEADROOM_BYTES;

/**
 * A vault envelope's contents, decrypted and checked. A vault with an unsupported format is refused with
 * `UnsupportedAccountFormatError` before anything is decrypted.
 */
export async function decryptVault(
  value: string,
  key: CryptoKey,
): Promise<AccountVault> {
  if (value.length > MAX_ACCOUNT_BYTES) throw new Error("Backup is too large");
  const data = JSON.parse(value);
  if (isUnsupportedAccountFormat(data))
    throw new UnsupportedAccountFormatError();
  if (
    !data ||
    data.format !== VAULT_FORMAT ||
    data.stack !== STACK ||
    Object.keys(data).length !== 4
  )
    throw new Error("Invalid backup");
  const plaintext = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: base64ToBytes(data.iv),
      additionalData: VAULT_AAD,
    },
    key,
    base64ToBytes(data.ciphertext),
  );
  return checkVault(
    await openedVault(parse(new TextDecoder().decode(plaintext))),
  );
}

/** Every check a saved or restored vault passes before it is used. */
export function checkVault(vault: AccountVault): AccountVault {
  if (
    vault.version !== 1 ||
    vault.keyFormat !== 1 ||
    !vault.keys?.accountId ||
    !Array.isArray(vault.activity) ||
    (vault.transactions !== undefined && !Array.isArray(vault.transactions))
  )
    throw new Error("Invalid account in backup");
  validateVaultRecords(vault);
  return vault;
}

/** The checks every saved record of a vault must pass to be read. */
export function validateVaultRecords(vault: AccountVault) {
  validateAccountAccess(vault);
  validateContacts(vault.contacts);
  vault.ethereumWallets = readEthereumWallets(vault.ethereumWallets);
  if (vault.ethereumWallets === undefined) delete vault.ethereumWallets;
  validateActivityRecipients(vault);
  validateTransferRecords(vault.transferRecords);
  validateAccountOrigin(vault);
  // A display estimate: one that doesn't hold together is dropped, never a reason to refuse it.
  keepValidValuation(vault);
  // This device's collection plan: entries that don't hold together are dropped.
  if (vault.autoCollect !== undefined)
    vault.autoCollect = readSchedule(vault.autoCollect);
  // What this device shows of its batched actions: entries that don't hold together are dropped.
  if (vault.batchSlots !== undefined)
    vault.batchSlots = readBatchSlots(vault.batchSlots);
}

/** The vault keeps its last valuation only when it holds together. */
function keepValidValuation(vault: AccountVault) {
  if (vault.lastValuation === undefined) return;
  const valuation = readSavedValuation(vault.lastValuation);
  if (valuation) vault.lastValuation = valuation;
  else delete vault.lastValuation;
}

/**
 * Two copies of one deployment's vault, merged by the account document's rules
 * (`mergeVaultMaterial`): no history is needed, and merging a copy again changes nothing.
 */
export function mergeAccountVault(
  current: AccountVault,
  restored: AccountVault,
  config?: Config,
): AccountVault {
  return mergeVaultMaterial(current, restored, config);
}

/**
 * Puts a merged vault in place of the open one. Its records are new objects, so every wallet built
 * on the one before is stale: it is built again, and what it still saves is merged into this vault
 * (wallet-storage.ts).
 */
export function replaceVault(session: Session, vault: AccountVault) {
  session.vault = vault;
  session.accountEpoch++;
}

const writes = new Map<string, Promise<void>>();
/** Resolves once every save queued for this account has finished, whatever its outcome. */
export async function savesSettled(storageKey: string) {
  for (
    let write = writes.get(storageKey);
    write;
    write = writes.get(storageKey)
  ) {
    await write.catch(() => {});
    if (writes.get(storageKey) === write) break;
  }
}
/** A registry entry the open vault took in, dropped after its next save (openIndependentAccount). */
const absorbedEntries = new WeakMap<Session, string>();
export interface SavedVault {
  session: Session;
  encrypted: string;
  savedAt: number;
  stateChangedAt: number;
}
const saveListeners = new Set<(saved: SavedVault) => void>();
export function onVaultSaved(listener: (saved: SavedVault) => void) {
  saveListeners.add(listener);
  return () => {
    saveListeners.delete(listener);
  };
}
export function assertUnlocked(session: Session) {
  if (session.locked)
    throw new Error(
      "This private account is locked. Reconnect before continuing.",
    );
}
/** A save that reported a failure: it may still have committed. */
const unconfirmed = new WeakMap<
  Session,
  { sequence: number; encrypted: string }
>();
/**
 * Writes `encrypted` over the number this session last read or wrote, and keeps the new one. Only
 * the tab holding the account's lock writes, so another number means another tab took the account
 * over: this session is locked and its save refused. A stored record that is this session's own
 * last save, which reported a failure but committed, is simply written over.
 */
async function writeSequenced(session: Session, encrypted: string) {
  // A session that never read the record (none outside tests) only writes over 0.
  let sequence = sequences.get(session) ?? 0;
  for (let retried = false; ; retried = true)
    try {
      const next = await writeAccountStorage(
        session.storageKey,
        encrypted,
        () => assertUnlocked(session),
        { sequence },
      );
      sequences.set(session, next!);
      unconfirmed.delete(session);
      return;
    } catch (error) {
      if (!(error instanceof AccountChangedError)) {
        unconfirmed.set(session, { sequence: sequence + 1, encrypted });
        throw error;
      }
      const last = unconfirmed.get(session);
      unconfirmed.delete(session);
      if (!retried && last) {
        const stored = await readAccountRecord(session.storageKey);
        if (
          stored.sequence === last.sequence &&
          stored.value === last.encrypted
        ) {
          sequence = last.sequence;
          continue;
        }
      }
      loseSession(session);
      throw error;
    }
}
export async function saveVault(
  session: Session,
  { backupAcknowledgement = false }: { backupAcknowledgement?: boolean } = {},
) {
  assertUnlocked(session);
  const vault = session.vault;
  const snapshot = structuredClone(vault);
  const previous = writes.get(session.storageKey) || Promise.resolve();
  const write = previous
    .catch(() => {})
    .then(async () => {
      assertUnlocked(session);
      const encrypted = await encryptVault(
        snapshot,
        session.encryptionKey,
        leaveOutOrders.get(session),
      );
      assertUnlocked(session);
      await writeSequenced(session, encrypted);
      savedBytes.set(session, encrypted.length);
      const absorbed = absorbedEntries.get(session);
      if (absorbed) {
        absorbedEntries.delete(session);
        // The saved vault holds the entry now. Failing to drop it fails no save: the next one
        // tries again, and merging it again changes nothing.
        try {
          const registry = await import("./multichain-account");
          await registry.dropRegistryEntries(
            session.address,
            session.encryptionKey,
            [absorbed],
            () => assertUnlocked(session),
          );
        } catch {
          if (!session.locked && !absorbedEntries.has(session))
            absorbedEntries.set(session, absorbed);
        }
      }
      session.vault.contacts ??= snapshot.contacts;
      if (!backupAcknowledgement) {
        const saved = {
          session,
          encrypted,
          savedAt: Date.now(),
          stateChangedAt: snapshot.stateChangedAt || 0,
        };
        for (const listener of saveListeners) {
          try {
            listener(saved);
          } catch {
            // A listener (backup status) must never undo a committed save.
          }
        }
      }
    });
  writes.set(session.storageKey, write);
  const clear = () => {
    if (writes.get(session.storageKey) === write)
      writes.delete(session.storageKey);
  };
  void write.then(clear, clear);
  return write;
}
