import {
  forgetPin,
  pinVaultKey,
  withPinAccess,
  type PinAccess,
  type PinSetup,
} from "./pin-unlock";
import { en } from "../../shared/i18n/core";
import {
  AccountFileError,
  UnsupportedAccountFormatError,
  WrongPasswordError,
  importVaultKey,
  newKdf,
  openAccountFile,
  parseSealedAccountFile,
  sealAccountFile,
  unwrapVaultKeyBytes,
  validateHeader,
  validateKdf,
  wrapVaultKey,
  type AccountFileHeader,
  type AccountKdf,
} from "./account-file";
import type { DeviceKey } from "./account-session";
import {
  createRootPhrase,
  normalizeRootPhrase,
  readRecoveryFile,
  recoverySetupCode,
  vaultKeysFromPhrase,
} from "./account-root";
import { backupLogKey, newBackupLog } from "./account-backup-relayer";
import { readCreationBlock } from "./account-creation-block";
import { deriveWrappingKey } from "./account-kdf";
import {
  ACCOUNT_MISSING,
  accountStorageKeys,
  forgetLostStorage,
  readAccountStorage,
  writeAccountStorage,
} from "./account-storage";
import { rememberAccount } from "./account-access";
import { cleanAccountName, isGenericName } from "./account-names";
import { accountStorageKey } from "./device-unlock";
import {
  STACK,
  encodeAccountDocument,
  mergeDocuments,
  readAccountDocument,
  type AccountDocument,
  type PoolEntry,
} from "./account-document";
import {
  deploymentPool,
  entryOf,
  registryEntries,
  retainRegistryEntries,
} from "./multichain-account";
import {
  accountLocks,
  assertReadable,
  assertSavable,
  assertUnlocked,
  decryptVault,
  mergeAccountVault,
  mergeAppRecords,
  newVault,
  openIndependentAccount,
  poolEntryOf,
  replaceVault,
  saveVault,
  savesSettled,
  vaultOfEntry,
  vaultWords,
} from "./storage";
import { saveRates } from "./saved-balances";
import { recoveryDigest } from "./account-backup-status";
import {
  forgetPasskeyCredential,
  passkeyVaultKey,
  newPasskeyPrf,
  validatePasskeyUnlock,
  wrapForPasskey,
  wrapWithPrf,
  type RegisteredPasskey,
  type NewPasskey,
  type PasskeyUnlock,
} from "./passkey-unlock";
import { BackupTooLargeError, MAX_BACKUP_FILE } from "./account-backup-crypto";
import { compactPoolState } from "./account-compaction";
import { mergeRecoveryStatus } from "./account-merge-material";
import { mergeAccountOrigin, validateAccountOrigin } from "./account-origin";
import { decode } from "./account-codec";
import { markRestored } from "./restore-checks";
import type { AccountVault, Config, Session } from "./types";

/**
 * Private accounts: 24 recovery words are the root (docs/protocol/ACCOUNT_STATE.md). Every key,
 * and the vault key that encrypts this device's copy and every account file, derives from them.
 * Password-backed accounts share a device password. An account created with only a passkey
 * keeps just the passkey wrap, independent of any other account on this device.
 * Nothing here talks to a server, and neither the words nor the device password leave the device.
 */
export const DEFAULT_ACCOUNT_NAME = "Private account";
const ACCESS = "seal:account-access:";
const accessKey = (id: string) => `${ACCESS}${id}`;

/** What this device keeps to unlock an account without its file. */
interface AccessIdentity {
  format: "seal-account-access";
  id: string;
  name: string;
  createdAt: number;
}

/** Local access only. v2 uses a password, v3 a passkey, v4 an iPhone PIN. */
export type AccessRecord = AccessIdentity &
  (
    | {
        version: 2;
        password: AccountFileHeader;
        passkey?: PasskeyUnlock;
        pin?: never;
      }
    | { version: 3; password?: never; passkey: PasskeyUnlock; pin?: never }
    | PinAccess
  );
export interface SavedPrivateAccount {
  passkeyOnly?: true;
  hasPin?: true;
  id: string;
  name: string;
}
/** Password credentials for accounts that have them. */
export type AccountUnlock = { password: string };
/** The decrypted contents of an account file (account-file.ts, version 4). */
const isId = (value: unknown): value is string =>
  typeof value === "string" && /^0x[\da-f]{40}$/.test(value);
const validName = (value: unknown): value is string =>
  typeof value === "string" && Boolean(value.trim()) && value.length <= 64;

function validateRecord(value: unknown, id?: string): AccessRecord {
  const record = value as AccessRecord;
  if (
    !record ||
    record.format !== "seal-account-access" ||
    (record.version !== 2 && record.version !== 3 && record.version !== 4) ||
    !isId(record.id) ||
    (id !== undefined && record.id !== id) ||
    !validName(record.name) ||
    !Number.isSafeInteger(record.createdAt)
  )
    throw new Error("Saved account access on this device is damaged.");
  if (
    Object.keys(record).some(
      (key) =>
        ![
          "format",
          "version",
          "id",
          "name",
          "createdAt",
          "password",
          "passkey",
          ...(record.version === 4 ? ["pin"] : []),
        ].includes(key),
    )
  )
    throw new Error("Unsupported saved account access format.");
  if (record.version === 4) {
    if ("password" in record)
      throw new Error("Unsupported saved account access format.");
    return {
      ...record,
      pin: validatePasskeyUnlock(record.pin),
      passkey:
        record.passkey === undefined
          ? undefined
          : validatePasskeyUnlock(record.passkey),
    };
  }
  if (record.version === 3) {
    if ("password" in record)
      throw new Error("Unsupported saved account access format.");
    return { ...record, passkey: validatePasskeyUnlock(record.passkey) };
  }
  const { passkey, ...rest } = record;
  return {
    ...rest,
    password: validateHeader(record.password),
    ...(passkey === undefined
      ? {}
      : { passkey: validatePasskeyUnlock(passkey) }),
  };
}

export async function readAccessRecord(id: string) {
  const stored = await readAccountStorage(accessKey(id));
  return stored ? validateRecord(JSON.parse(stored), id) : null;
}
const accessListeners = new Set<(id: string) => void>();
/** Calls `listener` with the account's id after this tab changes its access record. */
export function onAccessRecordChange(listener: (id: string) => void) {
  accessListeners.add(listener);
  return () => void accessListeners.delete(listener);
}
/** Longest wait for another tab's change to an access record, which takes a moment. */
const ACCESS_LOCK_WAIT_MS = 30_000;
/**
 * The only way an access record changes: under its Web Lock, `change` gets the record as it is
 * now (null if there is none) and returns what to write, or null to leave it. Two tabs never
 * write back an older copy over each other, such as a rename putting back the old password.
 * With `replaceDamaged` (creating or restoring the account), a record this version can't read
 * counts as none, so the new one replaces it.
 */
async function updateAccessRecord(
  id: string,
  change: (
    record: AccessRecord | null,
  ) => AccessRecord | null | Promise<AccessRecord | null>,
  {
    guard,
    replaceDamaged = false,
  }: { guard?: () => void; replaceDamaged?: boolean } = {},
) {
  const signal = AbortSignal.timeout(ACCESS_LOCK_WAIT_MS);
  try {
    return await accountLocks().request(accessKey(id), { signal }, async () => {
      const current = replaceDamaged
        ? await readAccessRecord(id).catch(() => null)
        : await readAccessRecord(id);
      const next = await change(current);
      if (!next) return null;
      await writeAccountStorage(
        accessKey(id),
        JSON.stringify(validateRecord(next, id)),
        guard,
      );
      // Retire old native credentials only after their replacements are durable.
      if (current?.pin && current.pin.credentialId !== next.pin?.credentialId)
        void forgetPin(current.pin.credentialId).catch(() => {});
      if (
        (current?.pin || next.pin) &&
        current?.passkey &&
        current.passkey.credentialId !== next.passkey?.credentialId
      )
        void forgetPasskeyCredential(current.passkey.credentialId);
      for (const listener of accessListeners) listener(id);
      return next;
    });
  } catch (error) {
    // A tab the browser froze while it held the lock never lets go.
    if (signal.aborted && error === signal.reason)
      throw new Error(
        "Another SEAL tab is still changing this account. Close other SEAL tabs, then try again.",
      );
    throw error;
  }
}

/** Include even a damaged access record when checking which accounts a clear would erase. */
export function savedAccessIds() {
  return accountStorageKeys()
    .filter((key) => key.startsWith(ACCESS))
    .map((key) => key.slice(ACCESS.length));
}

/** Accounts this browser can unlock, newest first, with when each was made. Public fields only. */
export async function listAccountRecords(): Promise<
  (SavedPrivateAccount & { createdAt: number })[]
> {
  const accounts: (SavedPrivateAccount & { createdAt: number })[] = [];
  for (const id of savedAccessIds()) {
    try {
      const record = await readAccessRecord(id);
      if (record)
        accounts.push({
          id: record.id,
          name: record.name,
          createdAt: record.createdAt,
          ...(record.version === 3 ? { passkeyOnly: true as const } : {}),
          ...(record.version === 4 ? { hasPin: true as const } : {}),
        });
    } catch {
      /* A damaged record is skipped; restoring its file replaces it. */
    }
  }
  return accounts.sort((a, b) => b.createdAt - a.createdAt);
}

/** Accounts this browser can unlock, newest first. Reads public fields only. */
export async function listPrivateAccounts(): Promise<SavedPrivateAccount[]> {
  return (await listAccountRecords()).map(
    ({ createdAt: _, ...account }) => account,
  );
}

/** Every access record saved here. A damaged one is skipped. */
async function accessRecords(): Promise<AccessRecord[]> {
  const records: AccessRecord[] = [];
  for (const id of savedAccessIds()) {
    const record = await readAccessRecord(id).catch(() => null);
    if (record) records.push(record);
  }
  return records.sort((a, b) => b.createdAt - a.createdAt);
}
/** The same Argon2id parameters and salt: the same password derives the same key. */
export function sameKdf(a: AccountKdf, b: AccountKdf) {
  const [x, y] = [validateKdf(a), validateKdf(b)];
  return (
    x.salt === y.salt &&
    x.memoryKiB === y.memoryKiB &&
    x.passes === y.passes &&
    x.parallelism === y.parallelism
  );
}
/** `raw`, this account's vault key, wrapped under the device password's key. */
const wrapForDevice = (raw: Uint8Array, device: DeviceKey) =>
  wrapVaultKey(raw, device.key, device.kdf);

/**
 * The device password's key, checked against an account saved here: for an account created or
 * added while every account is locked. Wrong for all of them: `WrongPasswordError`.
 */
export async function deviceKeyFromPassword(
  password: string,
): Promise<DeviceKey> {
  const tried: AccountKdf[] = [];
  for (const record of await accessRecords()) {
    if (!record.password) continue;
    const kdf = record.password.kdf;
    if (tried.some((done) => sameKdf(done, kdf))) continue;
    tried.push(kdf);
    const key = await deriveWrappingKey(password, kdf);
    try {
      (await unwrapVaultKeyBytes(record.password, key)).fill(0);
      return { kdf, key };
    } catch (error) {
      if (!(error instanceof WrongPasswordError)) throw error;
    }
  }
  throw new WrongPasswordError();
}

/**
 * Opens account `id` with the device password's key held since the last unlock: switching asks
 * for nothing. Null if this account isn't wrapped under that key yet (it kept a password of its
 * own from before); its password is then asked once.
 */
export async function openWithDeviceKey(
  config: Config,
  id: string,
  device: DeviceKey,
) {
  const record = await readAccessRecord(id);
  if (!record?.password || !sameKdf(record.password.kdf, device.kdf))
    return null;
  let raw: Uint8Array;
  try {
    raw = await unwrapVaultKeyBytes(record.password, device.key);
  } catch (error) {
    if (error instanceof WrongPasswordError) return null;
    throw error;
  }
  try {
    const session = await openPrivateAccount(
      config,
      record,
      await importVaultKey(raw),
    );
    return { session, vaultKey: raw };
  } catch (error) {
    raw.fill(0);
    throw error;
  }
}

/** A native launch and a manual passkey unlock both re-read the saved method
 * after verification. The caller clears the returned bytes after opening. */
export async function openWithPasskey(
  config: Config,
  id: string,
  saved: PasskeyUnlock,
  withLock: (open: () => Promise<Session>) => Promise<Session> = (open) =>
    open(),
) {
  // Safari needs the first await to start the prompt directly from the tap.
  const vaultKey = await passkeyVaultKey(id, saved);
  return openVerified(config, id, saved, "passkey", vaultKey, withLock);
}

export async function openWithPin(
  config: Config,
  id: string,
  pin: string,
  withLock: (open: () => Promise<Session>) => Promise<Session> = (open) =>
    open(),
) {
  const saved = (await readAccessRecord(id))?.pin;
  if (!saved)
    throw new Error(en("Restore with your recovery file or 24 words."));
  const vaultKey = await pinVaultKey(id, saved, pin);
  return openVerified(config, id, saved, "pin", vaultKey, withLock);
}

async function openVerified(
  config: Config,
  id: string,
  saved: PasskeyUnlock,
  method: "passkey" | "pin",
  vaultKey: Uint8Array,
  withLock: (open: () => Promise<Session>) => Promise<Session>,
) {
  try {
    const record = await readAccessRecord(id);
    if (record?.[method]?.credentialId !== saved.credentialId)
      throw new Error(en("Saved accounts changed. Cancel and try again."));
    const key = await importVaultKey(vaultKey);
    const session = await withLock(() =>
      openPrivateAccount(config, record, key),
    );
    return { session, vaultKey };
  } catch (error) {
    vaultKey.fill(0);
    throw error;
  }
}

/**
 * Re-wraps account `id` under the device password's key, so it opens with it from now on. `raw`
 * must be this account's vault key, as an unlock of it just produced. The caller zeroes it.
 */
export async function adoptDeviceKey(
  id: string,
  raw: Uint8Array,
  device: DeviceKey,
) {
  await updateAccessRecord(id, async (record) =>
    !record?.password || sameKdf(record.password.kdf, device.kdf)
      ? null
      : { ...record, password: await wrapForDevice(raw, device) },
  );
}

/**
 * After an unlock: every other account the same password opens, but under a salt of its own (made
 * before accounts shared one), moves to the device password's key. Others keep their own password
 * until they are opened once. Returns how many moved.
 */
export async function shareDevicePassword(password: string, device: DeviceKey) {
  let moved = 0;
  for (const record of await accessRecords()) {
    if (!record.password || sameKdf(record.password.kdf, device.kdf)) continue;
    let raw: Uint8Array;
    try {
      raw = await unwrapVaultKeyBytes(
        record.password,
        await deriveWrappingKey(password, record.password.kdf),
      );
    } catch {
      continue;
    }
    try {
      await adoptDeviceKey(record.id, raw, device);
      moved++;
    } finally {
      raw.fill(0);
    }
  }
  return moved;
}

/**
 * Renames an account saved here. The access record takes the name at once, so account files carry
 * it; the vault takes it now if the account is open, otherwise the next time it opens. Keys, the
 * password and the account's address never change.
 */
export async function renamePrivateAccount(
  id: string,
  name: string,
  open?: Session | null,
) {
  const clean = cleanAccountName(name);
  const session = open?.address === id && open.vault.access ? open : null;
  await updateAccessRecord(id, (record) => {
    if (!record) throw new Error("This account isn’t saved on this device.");
    if (session) assertUnlocked(session);
    return record.name === clean ? null : { ...record, name: clean };
  });
  if (session && session.vault.access!.name !== clean) {
    session.vault.access = { ...session.vault.access!, name: clean };
    session.name = clean;
    await saveVault(session);
  }
  return clean;
}

/**
 * The raw vault key, reached by this device's password. The caller zeroes it. This is the only
 * way to re-wrap the key, so changing the password always needs the current one.
 */
export async function unlockVaultKeyBytes(
  record: AccessRecord,
  unlock: AccountUnlock,
): Promise<Uint8Array> {
  if (!record.password) throw new WrongPasswordError();
  return unwrapVaultKeyBytes(
    record.password,
    await deriveWrappingKey(unlock.password, record.password.kdf),
  );
}

/** Opens this network's copy of an account, creating it from another network's if needed. */
export async function openPrivateAccount(
  config: Config,
  record: AccessRecord,
  vaultKey: CryptoKey,
): Promise<Session> {
  const storageKey = accountStorageKey(config, record.id);
  const open = async (context: string) => {
    const encrypted = await readAccountStorage(context);
    if (!encrypted) return;
    const vault = await decryptVault(encrypted, vaultKey).catch((error) => {
      throw error instanceof Error && error.name === "OperationError"
        ? new Error("Saved account data doesn’t match its access record.")
        : error;
    });
    if (vault.access?.kind !== "private" || vault.access.id !== record.id)
      throw new Error("Saved account data doesn’t match its access record.");
    return vault;
  };
  // Always open this deployment first. Never replace a damaged local vault.
  let initial = await open(storageKey);
  if (!initial?.recoveryVerifiedAt) {
    let unreadable: unknown;
    for (const context of accountStorageKeys()) {
      if (
        context === storageKey ||
        !/^seal:account:v1:/.test(context) ||
        !context.endsWith(`:${record.id}`)
      )
        continue;
      // Another deployment can supply a missing check, including for
      // accounts opened on both networks before this was shared.
      const other = await open(context).catch((error) => {
        unreadable ??= error;
      });
      if (!other) continue;
      initial ??= newVault(other.keys, {
        access: other.access,
        createdAt: other.createdAt,
      });
      Object.assign(initial, mergeRecoveryStatus(initial, other));
    }
    if (!initial) throw unreadable ?? new Error(ACCOUNT_MISSING);
  }
  const session = await openIndependentAccount(config, initial, vaultKey);
  try {
    // Renamed while locked: the vault takes the name this device shows.
    if (session.vault.access && session.vault.access.name !== record.name) {
      session.vault.access = { ...session.vault.access, name: record.name };
      session.name = record.name;
    }
    await saveVault(session);
    rememberAccount(config, session);
    return session;
  } catch (error) {
    session.releaseLock?.();
    throw error;
  }
}

export async function unlockPrivateAccount(
  config: Config,
  id: string,
  unlock: AccountUnlock,
  signal?: AbortSignal,
) {
  const record = await readAccessRecord(id);
  if (!record)
    throw new Error(
      "This account isn’t saved on this device. Restore it from your account file.",
    );
  if (!record.password) throw new WrongPasswordError();
  const device: DeviceKey = {
    kdf: record.password.kdf,
    key: await deriveWrappingKey(unlock.password, record.password.kdf),
  };
  const raw = await unwrapVaultKeyBytes(record.password, device.key);
  try {
    signal?.throwIfAborted();
    const session = await openPrivateAccount(
      config,
      record,
      await importVaultKey(raw),
    );
    return { session, vaultKey: raw, device };
  } catch (error) {
    raw.fill(0);
    throw error;
  }
}

/**
 * The device password's key for account `id`, checked against its access record: the proof that
 * passkey unlock asks for before it is set up. Wrong: `WrongPasswordError`.
 */
export async function checkedDeviceKey(
  id: string,
  password: string,
): Promise<DeviceKey> {
  const record = await readAccessRecord(id);
  if (!record) throw new Error("This account isn’t saved on this device.");
  if (!record.password) throw new WrongPasswordError();
  const device = {
    kdf: record.password.kdf,
    key: await deriveWrappingKey(password, record.password.kdf),
  };
  (await unwrapVaultKeyBytes(record.password, device.key)).fill(0);
  return device;
}

/**
 * Turns passkey unlock on for the open account (passkey-unlock.ts): `made`, a passkey just made for
 * it, with its PRF output `prf`, wraps the vault key that `device` (the device password's key,
 * checked or held since it was typed) unwraps. The device password keeps working. A passkey set
 * up before is replaced. On failure the new passkey is reported unknown to the platform.
 */
export async function savePasskeyUnlock(
  session: Session,
  device: DeviceKey,
  made: NewPasskey,
  prf: Uint8Array,
) {
  let raw: Uint8Array | undefined;
  try {
    assertUnlocked(session);
    if (made.account !== session.address)
      throw new Error("This passkey was made for another account.");
    const record = await readAccessRecord(session.address);
    if (!record) throw new Error("This account isn’t saved on this device.");
    if (!record.password || !sameKdf(device.kdf, record.password.kdf))
      throw new Error("Enter your device password to turn on passkey unlock.");
    raw = await unwrapVaultKeyBytes(record.password, device.key);
    await opensSavedVault(session, raw);
    const passkey = await wrapForPasskey(made, prf, raw);
    let replaced: string | undefined;
    await updateAccessRecord(
      record.id,
      (latest) => {
        if (!latest)
          throw new Error("This account isn’t saved on this device.");
        if (!latest.password || !sameKdf(device.kdf, latest.password.kdf))
          throw new WrongPasswordError();
        replaced = latest.passkey?.credentialId;
        return { ...latest, passkey };
      },
      { guard: () => assertUnlocked(session) },
    );
    if (replaced && replaced !== passkey.credentialId)
      void forgetPasskeyCredential(replaced);
    return passkey;
  } catch (error) {
    // Made but not saved: the platform may drop it.
    void forgetPasskeyCredential(made.credentialId);
    throw error;
  } finally {
    raw?.fill(0);
  }
}

/** Turns passkey unlock off: the wrapped key goes; the device password still opens the account. */
export async function disablePasskeyUnlock(id: string) {
  let removed: string | undefined;
  await updateAccessRecord(id, (record) => {
    if (!record?.passkey) return null;
    if (!record.password)
      throw new Error(
        "This passkey is the only way to unlock this account here.",
      );
    removed = record.passkey.credentialId;
    const { passkey: _, ...rest } = record;
    return rest;
  });
  if (removed) await forgetPasskeyCredential(removed);
}

/** True if the password opens this device's copy. Checked locally; nothing is sent. */
export async function checkPassword(id: string, password: string) {
  const record = await readAccessRecord(id);
  if (!record) throw new Error("This account isn’t saved on this device.");
  try {
    (await unlockVaultKeyBytes(record, { password })).fill(0);
    return true;
  } catch (error) {
    if (error instanceof WrongPasswordError) return false;
    throw error;
  }
}

/** A new account, held in memory until it is saved on this device. */
interface NewVault {
  config: Config;
  id: string;
  name: string;
  createdAt: number;
  vault: AccountVault;
  vaultKey: CryptoKey;
  /** The vault key's bytes (derived from the words), kept until the account is saved. */
  rawKey: Uint8Array;
  /** The 24 recovery words for a paper copy or PDF, kept in the vault as entropy. */
  phrase: string;
  /** Words drawn on this device, so no relayer can hold a copy yet. */
  fresh: boolean;
}

export interface NewAccount extends NewVault {
  header: AccountFileHeader;
  /** The device password's key, which wraps this account's vault key. */
  device: DeviceKey;
}

/** A vault for an account whose keys come from `phrase`. */
async function rootVault(phrase: string, name: string, createdAt: number) {
  const { root, keys } = await vaultKeysFromPhrase(phrase);
  const id = keys.accountId!;
  const vault = newVault(keys, {
    access: { kind: "private", id, name },
    createdAt,
  });
  return { root, vault, id };
}

async function recordRecoveryCheck(session: Session) {
  assertUnlocked(session);
  const vault = session.vault;
  const previous = vault.recoveryVerifiedAt;
  vault.recoveryVerifiedAt = Date.now();
  try {
    await saveVault(session);
  } catch (error) {
    vault.recoveryVerifiedAt = previous;
    throw error;
  }
}

/** Only confirms that the latest sheet was opened. Never accepts a code for sign-in or restore. */
export async function verifyRecoveryCode(session: Session, code: string) {
  assertUnlocked(session);
  const at = session.vault.recoverySavedAt;
  if (!at || recoverySetupCode(session.address, at) !== code)
    throw new Error(
      "That code doesn’t match. Open the latest PDF for this account or choose the file instead.",
    );
  await recordRecoveryCheck(session);
}

/** Ask for one word from each third of a handwritten backup. Keep only positions
 * between steps. A check always reads the unlocked account again. */
export function paperRecoveryCheck() {
  const positions = Array.from(
    crypto.getRandomValues(new Uint8Array(3)),
    (value, index) => index * 8 + (value % 8),
  );
  return {
    positions: Object.freeze(positions),
    async verify(session: Session, answers: readonly string[]) {
      const words = (await recoveryPhrase(session)).split(" ");
      if (
        answers.length !== positions.length ||
        !positions.every(
          (position, index) =>
            answers[index]?.trim().toLowerCase() === words[position],
        )
      ) {
        throw new Error(
          "Those words don’t match. Check the numbers on your paper and try again.",
        );
      }
      await recordRecoveryCheck(session);
    },
  };
}

/** Read an existing file or all 24 words locally and match the account before recording the check. */
export async function verifyRecoveryFile(
  session: Session,
  file: Uint8Array | string,
) {
  assertUnlocked(session);
  const phrase = await readRecoveryFile(file);
  const { keys } = await vaultKeysFromPhrase(phrase);
  if (keys.accountId !== session.vault.keys.accountId)
    throw new Error(
      typeof file === "string"
        ? "Those words belong to a different account. Type the words from the file you just saved."
        : "That recovery file belongs to a different account. Choose the file you just saved.",
    );
  await recordRecoveryCheck(session);
}

/** The recovery words of an unlocked account for a paper or PDF backup. */
export async function recoveryPhrase(session: Session) {
  assertUnlocked(session);
  return vaultWords(session.vault);
}

/** Opens an account file with the vault key its words derive, as a restore would. */
export async function readAccountFile(text: string, vaultKey: CryptoKey) {
  const file = parseSealedAccountFile(text);
  const document = readAccountDocument(await openAccountFile(file, vaultKey));
  return { file, document };
}

/**
 * A new account: fresh recovery words, their vault key wrapped by the device password on this
 * device: a new one for the first account, else the key the device password derives (held while
 * unlocked, or from `deviceKeyFromPassword`). Nothing is saved until `finishNewAccount`.
 */
export async function prepareNewAccount(
  config: Config,
  devicePassword: string | DeviceKey,
  options: {
    name?: string;
    cost?: { memoryKiB: number; passes: number };
    phrase?: string;
  } = {},
): Promise<NewAccount> {
  const account = await prepareVault(config, options);
  try {
    const device = await deviceKeyFor(devicePassword, options.cost);
    const header = await wrapForDevice(account.rawKey, device);
    return { ...account, device, header };
  } catch (error) {
    discardNewAccount(account);
    throw error;
  }
}

async function prepareVault(
  config: Config,
  options: { name?: string; phrase?: string },
): Promise<NewVault> {
  const name = (options.name ?? DEFAULT_ACCOUNT_NAME).trim();
  if (!validName(name)) throw new Error("Choose a name of 1–64 characters.");
  // Fresh words: the block is read before they exist, so nothing of theirs is older. Words the
  // caller brought (a restore) get none and are read from the deployment.
  const creationBlock = options.phrase
    ? undefined
    : await readCreationBlock(config);
  const phrase = normalizeRootPhrase(options.phrase ?? createRootPhrase());
  const createdAt = Date.now();
  const { root, vault, id } = await rootVault(phrase, name, createdAt);
  if (creationBlock) vault.creationBlock = creationBlock;
  // Fresh words have received nothing: every payment from the first sync on is news. Words the
  // caller brought may have, so their first sync counts what is there as seen.
  if (!options.phrase) vault.announcedPayments = [];
  const rawKey = new Uint8Array(root.vaultKey);
  try {
    return {
      config,
      id,
      name,
      createdAt,
      vault,
      vaultKey: await importVaultKey(rawKey),
      rawKey,
      phrase,
      fresh: !options.phrase,
    };
  } catch (error) {
    rawKey.fill(0);
    throw error;
  }
}

/** A password given for a device with no account yet gets a fresh salt. */
async function deviceKeyFor(
  access: string | DeviceKey,
  cost?: { memoryKiB: number; passes: number },
): Promise<DeviceKey> {
  if (typeof access !== "string") return access;
  const kdf = newKdf(cost);
  return { kdf, key: await deriveWrappingKey(access, kdf) };
}

export async function finishNewAccount(account: NewAccount): Promise<Session> {
  return saveNewVault(account, { version: 2, password: account.header });
}

/** Only save after a verified passkey assertion. No password or password-derived key exists. */
export async function finishPasskeyAccount(
  config: Config,
  name: string,
  { credentialId, salt, prf: registrationPrf }: RegisteredPasskey,
  /** Recovery words the person brought (the app's advanced signup); fresh ones otherwise. */
  phrase?: string,
) {
  // Creation can return a PRF result even if the next sign-in will fail. Exercise
  // the same verified assertion as a future unlock before creating any wallet. In the app,
  // creating already was that unlock (seal_app_keychain::create reads the new secret back
  // through Face ID or Touch ID, as every unlock does): a second prompt would prove nothing.
  let prf: Uint8Array;
  if (import.meta.env.VITE_SHELL === "app" && registrationPrf)
    prf = registrationPrf;
  else {
    registrationPrf?.fill(0);
    prf = await newPasskeyPrf({ credentialId, salt });
  }
  let account: NewVault | undefined;
  try {
    account = await prepareVault(config, { name, phrase });
    const passkey = await wrapWithPrf(
      prf,
      account.rawKey,
      account.id,
      credentialId,
      salt,
    );
    const session = await saveNewVault(account, { version: 3, passkey });
    return { session, vaultKey: account.rawKey };
  } catch (error) {
    discardNewAccount(account);
    throw error;
  } finally {
    prf.fill(0);
  }
}

export async function finishPinAccount(
  config: Config,
  name: string,
  setup: PinSetup,
  phrase?: string,
) {
  const account = await prepareVault(config, { name, phrase });
  try {
    const session = await withPinAccess(
      account.id,
      account.name,
      account.rawKey,
      setup,
      (access) => saveNewVault(account, access),
    );
    return { session, vaultKey: account.rawKey };
  } catch (error) {
    discardNewAccount(account);
    throw error;
  }
}

/** Upgrade or rotate only after a fresh unlock of this exact saved account. */
export async function changePin(
  session: Session,
  record: AccessRecord,
  current: string,
  setup: PinSetup,
) {
  assertUnlocked(session);
  if (record.id !== session.address)
    throw new Error(en("Saved accounts changed. Cancel and try again."));
  const raw = record.pin
    ? await pinVaultKey(record.id, record.pin, current)
    : record.version === 3
      ? await passkeyVaultKey(record.id, record.passkey)
      : await unlockVaultKeyBytes(record, { password: current });
  try {
    await opensSavedVault(session, raw);
    await withPinAccess(
      record.id,
      record.name,
      raw,
      setup,
      (access) =>
        updateAccessRecord(
          record.id,
          (latest) => {
            if (!latest || JSON.stringify(record) !== JSON.stringify(latest))
              throw new Error(
                en("Saved accounts changed. Cancel and try again."),
              );
            const { format, id, name, createdAt } = latest;
            return { format, id, name, createdAt, ...access };
          },
          { guard: () => assertUnlocked(session) },
        ),
      record.passkey,
    );
  } finally {
    raw.fill(0);
  }
}

async function saveNewVault(
  account: NewVault,
  access:
    | { version: 2; password: AccountFileHeader }
    | { version: 3; passkey: PasskeyUnlock }
    | PinAccess,
): Promise<Session> {
  await forgetLostStorage(account.id);
  const session = await openIndependentAccount(
    account.config,
    account.vault,
    account.vaultKey,
  );
  try {
    await saveVault(session);
    if (account.fresh) {
      // Its first copy goes to slot 0 without searching the relayers for older ones.
      await writeAccountStorage(
        backupLogKey(account.id),
        JSON.stringify(newBackupLog()),
      );
      // Words drawn just now hold nothing: the account opens at zero, with or without a network.
      // Words the person brought may hold funds, so theirs waits for a sync.
      await saveRates(session, { totals: {}, decimals: {}, shares: {} }).catch(
        () => {},
      );
    }
    // Written last, so a device lists only accounts it can fully open.
    await updateAccessRecord(
      account.id,
      () => ({
        format: "seal-account-access",
        ...access,
        id: account.id,
        name: account.name,
        createdAt: account.createdAt,
      }),
      { guard: () => assertUnlocked(session), replaceDamaged: true },
    );
    rememberAccount(account.config, session);
    return session;
  } catch (error) {
    session.releaseLock?.();
    throw error;
  }
}

export function discardNewAccount(account: NewVault | undefined) {
  account?.rawKey.fill(0);
}

/**
 * Restores from the 24 words on any device and origin (docs/protocol/ACCOUNT_STATE.md#restore).
 * The words and the chain give back every note the account made itself; the account files and
 * backup copies the same words open add what they can't (received notes, requests, payments sent,
 * intents, RFQ legs, actions in flight). Their documents are merged into this device's copy: this
 * deployment's entry into its vault, the others into the registry until their deployment opens.
 * Report unreadable relayer copies individually and continue with every readable copy. A file
 * explicitly selected by the user must open. An existing account is merged and unlocks with
 * the new device password.
 */
export async function restorePrivateAccount(
  config: Config,
  phrase: string,
  devicePassword: string | DeviceKey,
  options: RestoreOptions = {},
) {
  const result = await restoreAccount(config, phrase, devicePassword, options);
  return { ...result, device: result.device! };
}

export function restoreWithPin(
  config: Config,
  phrase: string,
  setup: PinSetup,
  options: RestoreOptions,
) {
  return restoreAccount(config, phrase, setup, options);
}

interface RestoreOptions {
  current?: Session | null;
  beforeMerge?: () => void;
  /** Backup copies, as text. */
  files?: string[];
  /** The account file the user chose, as text. */
  chosenFile?: string;
  cost?: { memoryKiB: number; passes: number };
  /** The name for an account new to this device whose files name none of their own. */
  name?: string;
  /**
   * The words came from a device (a QR transfer, the open account), not from the person: they
   * prove nothing about a copy of the words being kept.
   */
  wordsFromDevice?: boolean;
  /** Copies a network's relayers gave after the restore (`mergeRecoveredBackups`), not a restore. */
  backfill?: boolean;
}

/** `restorePrivateAccount`; with no device password, this device's access record is kept as is. */
async function restoreAccount(
  config: Config,
  phrase: string,
  devicePassword: string | DeviceKey | PinSetup | null,
  options: RestoreOptions = {},
) {
  const normalized = normalizeRootPhrase(phrase);
  const fresh = await rootVault(normalized, DEFAULT_ACCOUNT_NAME, Date.now());
  const raw = new Uint8Array(fresh.root.vaultKey);
  try {
    const vaultKey = await importVaultKey(raw);
    const id = fresh.id;
    await forgetLostStorage(id);
    const existing = await readAccessRecord(id).catch(() => null);
    /** Each copy that opened, with its place among `options.files` (none for the chosen file). */
    const copies: { document: AccountDocument; index?: number }[] = [];
    const skippedCopies = new Map<number, string>();
    for (const [index, text] of (options.files ?? []).entries())
      try {
        copies.push({
          document: (await readAccountFile(text, vaultKey)).document,
          index,
        });
      } catch (error) {
        skippedCopies.set(
          index,
          error instanceof AccountFileError
            ? error.message
            : en("This account file is damaged."),
        );
      }
    if (options.chosenFile !== undefined)
      copies.push({
        document: (await readAccountFile(options.chosenFile, vaultKey))
          .document,
      });
    const opened = copies.map((copy) => copy.document);
    const fromFiles = opened.map((o) => o.name).filter(Boolean) as string[];
    const name =
      existing?.name ??
      fromFiles.find((saved) => !isGenericName(saved)) ??
      (options.name ? cleanAccountName(options.name) : undefined) ??
      fromFiles.find(Boolean) ??
      DEFAULT_ACCOUNT_NAME;
    const createdAt = Math.min(
      existing?.createdAt ?? Date.now(),
      ...opened.flatMap((o) =>
        o.createdAt === undefined ? [] : [o.createdAt],
      ),
    );
    fresh.vault.access = { kind: "private", id, name };
    fresh.vault.createdAt = createdAt;
    if (devicePassword === null && !existing)
      throw new Error("This account isn’t saved on this device.");
    const usePin =
      devicePassword &&
      typeof devicePassword === "object" &&
      "pin" in devicePassword;
    const device =
      devicePassword === null || usePin
        ? null
        : await deviceKeyFor(devicePassword, options.cost);
    const password = device ? await wrapForDevice(raw, device) : null;
    const current = options.current?.address === id ? options.current : null;
    let session: Session;
    if (current) {
      assertUnlocked(current);
      options.beforeMerge?.();
      session = current;
    } else
      session = await openIndependentAccount(config, fresh.vault, vaultKey);
    let document: AccountDocument = {
      stack: STACK,
      exportedAt: 0,
      pools: [],
    };
    let merged = 0;
    try {
      // A copy that holds this deployment's entry under another deployment's creation block
      // doesn't merge into this vault (`mergeAccountOrigin`): it is skipped and reported, and
      // every other copy is restored. The file the person chose must merge.
      const pool = session.vault.sealWallet ?? deploymentPool(config);
      for (const { document: copy, index } of copies) {
        const entry = entryOf(copy.pools, session.storageKey, pool);
        if (entry && !fromThisDeployment(session, entry)) {
          if (index === undefined)
            throw new AccountFileError(
              en(
                "This account file holds this network’s records for another deployment of SEAL, so they can’t be merged here.",
              ),
            );
          skippedCopies.set(
            index,
            en("This backup copy belongs to another deployment of SEAL."),
          );
          continue;
        }
        // One copy with an app record its reader refuses must not fail the merge of the others.
        try {
          if (entry) assertReadable(vaultOfEntry(session.vault, entry));
          document = mergeDocuments(document, copy, mergeAppRecords);
        } catch {
          const damaged = en("This account file is damaged.");
          if (index === undefined) throw new AccountFileError(damaged);
          skippedCopies.set(index, damaged);
          continue;
        }
        merged++;
      }
      const mine = entryOf(document.pools, session.storageKey, pool);
      // The other deployments' entries first: if keeping them fails, this vault is as it was. A
      // copy is never trusted to be current on any network: each reads every memo again when its
      // deployment opens and merges its entry (the lower memo position wins).
      const others = document.pools
        .filter((entry) => entry !== mine)
        .map((entry) => ({
          ...entry,
          state: { ...entry.state, memosScanned: 0 },
        }));
      await retainRegistryEntries(id, vaultKey, others, () =>
        assertUnlocked(session),
      );
      // Merged, checked and put in place in one step, with nothing awaited in between: a wallet of
      // the open account that saves meanwhile merges into the result (wallet-storage.ts). A merge
      // the save would refuse fails here, before anything of the open session is replaced.
      let vault = session.vault;
      if (mine)
        vault = mergeAccountVault(vault, vaultOfEntry(vault, mine), config);
      // A copy is never trusted to be current: every memo is read again. The notes themselves
      // come back from the words and the pool's logs at every sync.
      if (vault.sealWallet)
        vault = {
          ...vault,
          sealWallet: { ...vault.sealWallet, memosScanned: 0 },
        };
      assertSavable(vault);
      replaceVault(session, vault);
      session.accountSyncStatus = "checking";
      // New to this device: what the account received before is history, not news. Its first
      // sync counts every payment it holds as seen (payment-arrivals.ts).
      if (!current && !existing) delete session.vault.announcedPayments;
      if (!options.wordsFromDevice)
        session.vault.recoveryVerifiedAt ??= Date.now();
      // Copies made before a rename carry the old name: this device's name wins.
      session.vault.access = { kind: "private", id, name };
      session.name = name;
      await saveVault(session);
      // Only this network's relayers were asked, and only its memos are read again: every other
      // network does both when it next opens here (restore-checks.ts).
      if (!options.backfill) await markRestored(session).catch(() => {});
      // A rename since `existing` was read keeps its name: this device's name wins.
      if (usePin)
        await withPinAccess(id, name, raw, devicePassword, (access) =>
          updateAccessRecord(
            id,
            (latest) => ({
              format: "seal-account-access",
              id,
              name: latest?.name ?? name,
              createdAt,
              ...access,
            }),
            { guard: () => assertUnlocked(session), replaceDamaged: true },
          ),
        );
      else if (password)
        await updateAccessRecord(
          id,
          // The vault key is the words', so a passkey set up here still opens it.
          (latest) => ({
            format: "seal-account-access",
            version: 2,
            id,
            name: latest?.name ?? name,
            createdAt,
            password,
            passkey: latest?.passkey,
          }),
          { guard: () => assertUnlocked(session), replaceDamaged: true },
        );
      rememberAccount(config, session);
    } catch (error) {
      if (!current) session.releaseLock?.();
      throw error;
    }
    return {
      session,
      vaultKey: raw,
      device,
      exportedAt: document.exportedAt,
      merged: Boolean(current || existing || merged),
      skipped: skippedCopies.size,
      skippedCopies,
    };
  } catch (error) {
    raw.fill(0);
    throw error;
  }
}

/**
 * Whether a copy's entry for this deployment was saved by it: the creation block it names, if any,
 * is this deployment's and agrees with the open vault's (`mergeAccountOrigin`).
 */
function fromThisDeployment(session: Session, entry: PoolEntry) {
  try {
    const app =
      entry.app === undefined ? {} : decode<Partial<AccountVault>>(entry.app);
    const creationBlock = app.creationBlock;
    if (!creationBlock) return true;
    validateAccountOrigin({ creationBlock }, session.storageKey);
    mergeAccountOrigin(session.vault, { creationBlock } as AccountVault);
    return true;
  } catch {
    return false;
  }
}

/** Merge relayer documents into the still-unlocked account using its existing access method. */
export async function mergeRecoveredBackups(
  config: Config,
  session: Session,
  files: string[],
  guard: () => void,
) {
  const restored = await restoreAccount(
    config,
    await recoveryPhrase(session),
    null,
    {
      current: session,
      files,
      beforeMerge: guard,
      wordsFromDevice: true,
      backfill: true,
    },
  );
  restored.vaultKey.fill(0);
  return restored.skippedCopies;
}

/** The vault key the words derive, if they open this device's copy of account `id`. */
export async function unlockWithWords(id: string, phrase: string) {
  const { root, keys } = await vaultKeysFromPhrase(phrase);
  if (keys.accountId !== id)
    throw new Error("These recovery words belong to a different account.");
  return new Uint8Array(root.vaultKey);
}

/**
 * A fresh account file (account-file.ts): the account document of every pool this browser holds
 * the account on, from each deployment's saved vault and the registry. It saves what this tab holds
 * first. Needs no password: only the recovery words (or this unlocked device) open it. With
 * `relayer`, it must fit a relayer backup's fixed size (`BackupTooLargeError`). `digest` is the
 * recovery digest of this deployment's copy (account-backup-status.ts).
 */
export async function exportAccountFile(
  session: Session,
  { relayer = false }: { relayer?: boolean } = {},
) {
  assertUnlocked(session);
  const record = await readAccessRecord(session.address);
  if (!record)
    throw new Error("This account’s access record is missing on this device.");
  // The file holds what this tab holds, so it is made even when that can't be saved here (a vault
  // too large to save, storage refusing writes): it may be the way out. Not when it holds a record
  // its own reader refuses: no restore would accept the file.
  await saveVault(session).catch((error) => {
    if (session.locked) throw error;
    assertReadable(session.vault);
  });
  await savesSettled(session.storageKey);
  const digest = recoveryDigest(session.vault);
  const pools: PoolEntry[] = [];
  for (const context of accountStorageKeys()) {
    if (
      !/^seal:account:v1:/.test(context) ||
      !context.endsWith(`:${session.address}`)
    )
      continue;
    let vault = session.vault;
    if (context !== session.storageKey) {
      const stored = await readAccountStorage(context);
      if (!stored) continue;
      try {
        vault = await decryptVault(stored, session.encryptionKey);
      } catch (error) {
        // A copy with an unsupported format holds nothing this file can carry.
        if (error instanceof UnsupportedAccountFormatError) continue;
        throw error;
      }
    }
    const entry = poolEntryOf(vault, context);
    if (entry) pools.push(entry);
  }
  const exportedAt = Date.now();
  const document = mergeDocuments(
    {
      stack: STACK,
      exportedAt,
      name: record.name,
      createdAt: record.createdAt,
      pools,
    },
    {
      stack: STACK,
      exportedAt,
      pools: await registryEntries(session.address, session.encryptionKey),
    },
    mergeAppRecords,
  );
  // Records that are final and needed for nothing stay out (account-compaction.ts).
  document.pools = document.pools.map((entry) => ({
    ...entry,
    state: compactPoolState(entry.state),
  }));
  const text = await sealAccountFile(
    session.encryptionKey,
    encodeAccountDocument(document),
  );
  const size = new TextEncoder().encode(text).length;
  if (relayer && size > MAX_BACKUP_FILE) throw new BackupTooLargeError();
  // Prove the file opens before anyone relies on it.
  await readAccountFile(text, session.encryptionKey);
  assertUnlocked(session);
  return {
    text,
    exportedAt,
    digest,
    /** The file's size, for the relayer backup's fullness. */
    headBytes: relayer ? size : undefined,
  };
}

/** The key must open this device's saved copy before anything is re-wrapped. */
async function opensSavedVault(session: Session, raw: Uint8Array) {
  const saved = await readAccountStorage(session.storageKey);
  if (!saved) throw new Error("Save the account before changing its access.");
  try {
    await decryptVault(saved, await importVaultKey(raw));
  } catch {
    throw new Error("Saved account access doesn’t match this account.");
  }
}

export async function changePassword(
  session: Session,
  unlock: AccountUnlock | { phrase: string },
  password: string,
  options: {
    cost?: { memoryKiB: number; passes: number };
    /** The current device password's key, if held: it opens the other accounts. */
    device?: DeviceKey | null;
  } = {},
): Promise<DeviceKey> {
  assertUnlocked(session);
  const record = await readAccessRecord(session.address);
  if (!record) throw new Error("This account isn’t saved on this device.");
  if (!record.password)
    throw new Error(
      "This passkey is the only way to unlock this account here.",
    );
  const current: DeviceKey | null =
    "phrase" in unlock
      ? options.device && sameKdf(options.device.kdf, record.password.kdf)
        ? options.device
        : null
      : {
          kdf: record.password.kdf,
          key: await deriveWrappingKey(unlock.password, record.password.kdf),
        };
  const raw =
    "phrase" in unlock
      ? await unlockWithWords(session.address, unlock.phrase)
      : await unwrapVaultKeyBytes(record.password, current!.key);
  try {
    await opensSavedVault(session, raw);
    const next = await deviceKeyFor(password, options.cost);
    // The other accounts first, this one last: an interrupted change leaves some accounts on
    // each password, and an account still on the old one moves over the first time it opens.
    // Each record is read again under its lock: a rename made meanwhile keeps its name.
    if (current)
      for (const other of await accessRecords()) {
        if (other.id === record.id) continue;
        await updateAccessRecord(
          other.id,
          async (latest) => {
            if (!latest?.password || !sameKdf(latest.password.kdf, current.kdf))
              return null;
            const key = await unwrapVaultKeyBytes(latest.password, current.key);
            try {
              return { ...latest, password: await wrapForDevice(key, next) };
            } finally {
              key.fill(0);
            }
          },
          { guard: () => assertUnlocked(session) },
        );
      }
    await updateAccessRecord(
      record.id,
      async (latest) => {
        if (!latest)
          throw new Error("This account isn’t saved on this device.");
        if (!latest.password) throw new WrongPasswordError();
        return { ...latest, password: await wrapForDevice(raw, next) };
      },
      { guard: () => assertUnlocked(session) },
    );
    return next;
  } finally {
    raw.fill(0);
  }
}
