import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import ethereumRecord from "../../../config/ethereum/mainnet-config.json";
import baseRecord from "../../../config/base/mainnet-config.json";
import sepoliaRecord from "../../../config/sepolia/testnet-config.json";
import { validateConfig } from "./config";
import { createRootPhrase, deriveRootKeys } from "./account-root";
import {
  emptyPositionWalletState,
  reservedByInFlight,
  type PositionWalletState,
} from "@seal-pool/sdk/stark";
import { accountKeyCache, scopeAccountKeyCache } from "./account-key-cache";
import { RemovalVerification } from "./account-removal";
import {
  adoptDeviceKey,
  changePassword,
  checkPassword,
  deviceKeyFromPassword,
  openWithDeviceKey,
  sameKdf,
  shareDevicePassword,
  discardNewAccount,
  exportAccountFile,
  finishNewAccount,
  finishPasskeyAccount,
  recoveryPhrase,
  listPrivateAccounts,
  prepareNewAccount,
  readAccessRecord,
  readAccountFile,
  restorePrivateAccount,
  unlockPrivateAccount,
  unlockWithWords,
  verifyRecoveryFile,
  verifyRecoveryCode,
  paperRecoveryCheck,
  checkedDeviceKey,
  disablePasskeyUnlock,
  openPrivateAccount,
  savePasskeyUnlock,
  type NewAccount,
} from "./private-account";
import {
  PasskeyCancelledError,
  PasskeyUnsupportedError,
  createPasskey,
  registerPasskey,
  newPasskeyPrf,
  passkeyVaultKey,
} from "./passkey-unlock";
import type { DeviceKey } from "./account-session";
import { fakePasskeys } from "../test-support/fake-passkey";
import {
  UnsupportedAccountFormatError,
  KDF_LIMITS,
  WrongPasswordError,
  importVaultKey,
} from "./account-file";
import {
  depositGate,
  readRecoveryFile,
  recoveryFileName,
  recoveryFilePdf,
  recoverySetupCode,
  rootKeysOf,
  vaultKeysFromPhrase,
} from "./account-root";
import {
  initializeAccountStorage,
  readAccountStorage,
  writeAccountStorage,
} from "./account-storage";
import {
  backupChoice,
  backupKeys,
  forgetBackupSecret,
} from "./account-backup-keys";
import { deriveBackupKeys } from "./account-backup-crypto";
import {
  backupLogKey,
  newBackupLog,
  validBackupLog,
} from "./account-backup-relayer";
import {
  accountLockReleased,
  decryptVault,
  saveVault,
  vaultWords,
} from "./storage";
import { accountBundleStorageKey, registryEntries } from "./multichain-account";
import { sealWalletStorage } from "./wallet-storage";
import {
  forgetUnlock,
  heldDeviceKey,
  holdDeviceKey,
  rememberUnlock,
  resumeUnlock,
  setAutoLockMinutes,
  unlockedAccountId,
} from "./account-session";
import {
  backupState,
  passwordCheckDue,
  recordBackup,
  recordPasswordCheck,
} from "./account-backup-status";
import { h32, inFlightRecord, sampleState } from "../test-support/pool-state";
import type { Config, Session } from "./types";

const POOL = "0x00000000000000000000000000000000000000a1";
const SEAL = { chainId: 11155111, pool: POOL };
const ELSEWHERE = {
  chainId: 1,
  pool: "0x00000000000000000000000000000000000000c3",
};
// `sealPool` names the deployment's hash-based pool (deploymentPool in multichain-account.ts).
const config = {
  version: 1,
  chainId: 11155111,
  pool: "0x0000000000000000000000000000000000000031",
  deploymentId: "private-account-test",
  sealPool: SEAL,
} as unknown as Config;
/** Another deployment, of another hash-based pool. */
const elsewhere = {
  ...config,
  chainId: 1,
  deploymentId: "mainnet",
  sealPool: ELSEWHERE,
} as unknown as Config;
/** A received note: only the account's own copy knows it. */
const received = (byte: number) => ({
  position: h32(0x10),
  shares: String(byte),
  cm: h32(byte),
  blind: [1, 2, 3, 4, 5, 6, 7],
  source: "received" as const,
});
const cost = { memoryKiB: KDF_LIMITS.minMemoryKiB, passes: 1 };
const password = "maple orbit kettle violin harbor canyon";
const sessions: Session[] = [];
const track = (session: Session) => {
  sessions.push(session);
  return session;
};
function storage() {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    key: (i: number) => [...values.keys()][i] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
    clear: () => values.clear(),
  };
}
/** A second device or origin: nothing of this account is saved there. */
async function freshDevice() {
  for (const session of sessions.splice(0)) {
    session.releaseLock?.();
    await accountLockReleased(session.storageKey);
  }
  vi.stubGlobal("localStorage", storage());
  vi.stubGlobal("sessionStorage", storage());
  vi.stubGlobal("indexedDB", new IDBFactory());
  await initializeAccountStorage();
}
beforeEach(async () => {
  const held = new Map<string, Promise<unknown>>();
  vi.stubGlobal("navigator", {
    locks: {
      request: (
        name: string,
        options: LockOptions | LockGrantedCallback<unknown>,
        callback?: LockGrantedCallback<unknown>,
      ) => {
        const action = typeof options === "function" ? options : callback!;
        if (
          typeof options === "object" &&
          options.ifAvailable &&
          held.has(name)
        )
          return Promise.resolve(action(null));
        const result = (held.get(name) || Promise.resolve()).then(() =>
          action({ name, mode: "exclusive" }),
        );
        held.set(name, result);
        void result
          .finally(() => {
            if (held.get(name) === result) held.delete(name);
          })
          .catch(() => {});
        return result;
      },
    },
  });
  // Nothing in the account path may touch the network.
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw new Error("No network access allowed");
    }),
  );
  await freshDevice();
});
afterEach(async () => {
  for (const session of sessions.splice(0)) {
    session.releaseLock?.();
    await accountLockReleased(session.storageKey);
  }
  vi.unstubAllGlobals();
});

async function create(rootPhrase?: string) {
  const account: NewAccount = await prepareNewAccount(config, password, {
    cost,
    phrase: rootPhrase,
  });
  const phrase = account.phrase;
  const rawKey = account.rawKey.slice();
  const session = track(await finishNewAccount(account));
  return { account, phrase, rawKey, session };
}
it("starts the backup log of fresh words at slot 0, and leaves brought words to be searched", async () => {
  const { account, phrase } = await create();
  const log = await readAccountStorage(backupLogKey(account.id));
  expect(validBackupLog(JSON.parse(log!))).toBe(true);
  expect(JSON.parse(log!)).toEqual(newBackupLog());
  const first = sessions.splice(0)[0];
  first.releaseLock?.();
  await accountLockReleased(first.storageKey);
  await freshDevice();
  const brought = await create(phrase);
  expect(await readAccountStorage(backupLogKey(brought.account.id))).toBeNull();
});

it("creates an account from 24 fresh words; this device keeps only the device-password wrap", async () => {
  const { session, account, phrase } = await create();
  expect(phrase.split(" ")).toHaveLength(24);
  expect(session.vault.access).toEqual({
    kind: "private",
    id: account.id,
    name: "Private account",
  });
  expect(await listPrivateAccounts()).toEqual([
    { id: account.id, name: "Private account" },
  ]);
  // The keys are the words' keys; the vault keeps the words' entropy.
  const { keys } = await vaultKeysFromPhrase(phrase);
  expect(session.vault.keys.spendKeyHash).toBe(keys.spendKeyHash);
  expect(session.vault.keys.root).toEqual(keys.root);
  const record = await readAccessRecord(account.id);
  expect(record!.password).toMatchObject({
    format: "seal-account",
    version: 2,
  });
  expect(JSON.stringify(record)).not.toContain(password);
  expect(JSON.stringify(record)).not.toContain(
    phrase.split(" ")[0] + " " + phrase.split(" ")[1],
  );
  // No browser deposit before a recovery backup is checked.
  expect(depositGate(session.vault)).toMatch(/recovery words/);
});

it("prints offline backup hints without links, credentials or changes to the attached words", async () => {
  const phrase = createRootPhrase((size) => new Uint8Array(size));
  const account = { id: "0x1234", name: "Archive" };
  const original = recoveryFilePdf(phrase, account, 123456);
  const pdf = recoveryFilePdf(
    phrase,
    {
      ...account,
      backupRelayers: [
        "https://archive.example:8443",
        "https://archive.example:8443",
        "https://user@private.example",
        "https://path.example/private",
        "https://query.example?private",
        "https://fragment.example#private",
        "file:///private",
        "https://malformed.example\n/Launch",
      ],
    },
    123456,
  );
  const text = new TextDecoder("latin1").decode(pdf);
  expect(text).toContain("Backup relayers");
  expect(text.match(/archive \. example:8443/g)).toHaveLength(1);
  expect(text).not.toMatch(
    /private|query \.|fragment \.|path \.|malformed|\/URI|\/JavaScript|\/Launch|\/Image|https?:\/\//i,
  );
  expect(await readRecoveryFile(pdf)).toBe(phrase);
  expect(await readRecoveryFile(original)).toBe(phrase);
  expect(
    recoveryFilePdf(phrase, { ...account, backupRelayers: [] }, 123456),
  ).toEqual(original);
});

it("the recovery file is a static PDF that holds the words, and checks locally", async () => {
  // “seed” is a valid BIP39 word. Use a fixed phrase so the PDF label check only tests labels.
  const { session, phrase } = await create(
    createRootPhrase((length) => new Uint8Array(length)),
  );
  const pdf = recoveryFilePdf(phrase, {
    id: session.address,
    name: session.name,
  });
  const text = new TextDecoder("latin1").decode(pdf);
  expect(text.startsWith("%PDF-")).toBe(true);
  expect(text).not.toMatch(/\/URI|\/JavaScript|\/Launch|\/Image|https?:\/\//);
  expect(text).toContain(
    "Anyone with this file or these words controls your funds",
  );
  expect(await readRecoveryFile(pdf)).toBe(phrase);
  expect(recoveryFileName("Rainy / day", Date.UTC(2026, 9, 29))).toBe(
    "seal-account-Rainy-day-Oct-29-2026.pdf",
  );
  expect(recoveryFileName(undefined, Date.UTC(2026, 9, 29))).toBe(
    "seal-account-Account-Oct-29-2026.pdf",
  );
  expect(text).not.toMatch(
    /recovery[-_ ]?words|seal[-_]recovery|mnemonic|seed/i,
  );
  const other = await prepareNewAccount(config, password, { cost });
  await expect(
    verifyRecoveryFile(
      session,
      recoveryFilePdf(other.phrase, { id: other.id, name: other.name }),
    ),
  ).rejects.toThrow("different account");
  discardNewAccount(other);
  await expect(
    verifyRecoveryFile(session, new TextEncoder().encode("holiday notes")),
  ).rejects.toThrow("24 words");
  expect(session.vault.recoveryVerifiedAt).toBeUndefined();
  await verifyRecoveryFile(session, pdf);
  expect(session.vault.recoveryVerifiedAt).toBeGreaterThan(0);
  expect(depositGate(session.vault)).toBeUndefined();
  // Typed words, numbered as on a printout, read back the same.
  expect(
    await readRecoveryFile(
      phrase
        .split(" ")
        .map((w, i) => `${i + 1}. ${w}`)
        .join("\n"),
    ),
  ).toBe(phrase);
  await expect(
    readRecoveryFile(phrase.split(" ").slice(1).join(" ")),
  ).rejects.toThrow("24 words");
});

it("checks three different parts of the paper backup without requiring a download", async () => {
  const { session } = await create();
  const words = (await recoveryPhrase(session)).split(" ");
  const check = paperRecoveryCheck();
  expect(check.positions.map((i) => Math.floor(i / 8))).toEqual([0, 1, 2]);
  const answers = check.positions.map((i) => words[i]);
  await expect(check.verify(session, [])).rejects.toThrow(/don’t match/);
  await expect(
    check.verify(session, [...answers.slice(0, 2), "wrong-word"]),
  ).rejects.toThrow(/don’t match/);
  expect(depositGate(session.vault)).toBeDefined();
  await check.verify(
    session,
    answers.map((word) => " " + word.toUpperCase()),
  );
  expect(session.vault.recoverySavedAt).toBeUndefined();
  expect(session.vault.recoveryVerifiedAt).toBeGreaterThan(0);
  expect(depositGate(session.vault)).toBeUndefined();
});

it("only the latest download for this account can confirm its setup code", async () => {
  const phrase = createRootPhrase((size) => new Uint8Array(size));
  const { session } = await create(phrase);
  const code = recoverySetupCode(session.address, 123456);
  expect(code).toMatch(/^\d{6}$/);
  await expect(verifyRecoveryCode(session, code)).rejects.toThrow(
    /doesn’t match/,
  );
  session.vault.recoverySavedAt = 123456;
  await expect(
    verifyRecoveryCode(session, recoverySetupCode("other", 123456)),
  ).rejects.toThrow(/doesn’t match/);
  session.vault.recoverySavedAt = 123457;
  await expect(verifyRecoveryCode(session, code)).rejects.toThrow(
    /doesn’t match/,
  );
  expect(depositGate(session.vault)).toMatch(/recovery words/);
  await verifyRecoveryCode(session, recoverySetupCode(session.address, 123457));
  expect(depositGate(session.vault)).toBeUndefined();
});

it("unlocks by device password, and refuses a wrong one", async () => {
  const { session, account } = await create();
  session.releaseLock?.();
  await accountLockReleased(session.storageKey);
  await expect(
    unlockPrivateAccount(config, account.id, {
      password: "nope nope nope nope nope",
    }),
  ).rejects.toBeInstanceOf(WrongPasswordError);
  const opened = await unlockPrivateAccount(config, account.id, { password });
  track(opened.session);
  expect(opened.session.vault.keys.spendKeyHash).toBe(
    account.vault.keys.spendKeyHash,
  );
  expect(opened.vaultKey).toHaveLength(32);
  expect(await checkPassword(account.id, password)).toBe(true);
  expect(await checkPassword(account.id, `${password}x`)).toBe(false);
});

it("restores on a fresh device from the words alone, merging every file and backup copy", async () => {
  const { session, account, phrase } = await create();
  session.vault.sealWallet!.notes.push(received(0xd1));
  await saveVault(session);
  const { text } = await exportAccountFile(session);
  expect(JSON.parse(text)).toMatchObject({
    format: "seal-account",
    stack: "hash-based",
  });
  expect(text).not.toContain(phrase.split(" ")[0] + " ");
  await freshDevice();
  // The words alone: the account, with nothing else.
  const bare = await restorePrivateAccount(config, phrase, "fresh device pw", {
    cost,
  });
  track(bare.session);
  expect(bare.session.address).toBe(account.id);
  expect(bare.session.vault.keys.spendKeyHash).toBe(
    account.vault.keys.spendKeyHash,
  );
  bare.session.releaseLock?.();
  await accountLockReleased(bare.session.storageKey);
  await freshDevice();
  const restored = await restorePrivateAccount(
    config,
    phrase,
    "fresh device pw",
    {
      files: ["{", text, "{}"],
      cost,
    },
  );
  track(restored.session);
  expect([...restored.skippedCopies.keys()]).toEqual([0, 2]);
  expect(restored.session.vault.sealWallet!.notes).toEqual([received(0xd1)]);
  // Nothing says how far a copy read the memos: they are read again.
  expect(restored.session.vault.sealWallet!.memosScanned).toBe(0);
  expect(await checkPassword(account.id, "fresh device pw")).toBe(true);
  // A different network opens the same identity, without copying its history.
  restored.session.releaseLock?.();
  await accountLockReleased(restored.session.storageKey);
  const elsewhere = await unlockPrivateAccount(
    { ...config, deploymentId: "another-pool" },
    account.id,
    { password: "fresh device pw" },
  );
  track(elsewhere.session);
  expect(elsewhere.session.storageKey).toContain("another-pool");
});

it("restores or creates an account whose database the browser lost, which no unlock opens empty", async () => {
  const { session, account, phrase } = await create();
  const { text } = await exportAccountFile(session);
  let open = session;
  const loseDatabase = async () => {
    await writeAccountStorage(accountBundleStorageKey(account.id), "lost too");
    open.releaseLock?.();
    await accountLockReleased(open.storageKey);
    vi.stubGlobal("indexedDB", new IDBFactory());
    await initializeAccountStorage();
  };
  for (const bringBack of [
    () => restorePrivateAccount(config, phrase, password, { cost }),
    () =>
      restorePrivateAccount(config, phrase, password, {
        chosenFile: text,
        cost,
      }),
    () => create(phrase),
  ]) {
    await loseDatabase();
    const removal = new RemovalVerification([account.id]);
    for (const refused of [
      () => unlockPrivateAccount(config, account.id, { password }),
      () => removal.verify({ password }),
    ])
      await expect(refused()).rejects.toThrow(
        "Restore it with your 24 recovery words",
      );
    open = track((await bringBack()).session);
    await removal.verify({ password });
    expect(removal.next).toBeUndefined();
  }
});

it("merges a file into the copy on this device instead of replacing it", async () => {
  const { session, phrase } = await create();
  const { text } = await exportAccountFile(session);
  session.vault.sealWallet!.notes.push(received(0xd2));
  await saveVault(session);
  const restored = await restorePrivateAccount(config, phrase, password, {
    current: session,
    files: [text],
    cost,
  });
  expect(restored.merged).toBe(true);
  expect(restored.session).toBe(session);
  expect(session.vault.sealWallet!.notes).toEqual([received(0xd2)]);
});

it("merges the account file the user chose with the backup copies", async () => {
  const { session, phrase } = await create();
  const copy = async (byte: number) => {
    session.vault.sealWallet!.notes = [received(byte)];
    await saveVault(session);
    return exportAccountFile(session);
  };
  const backup = await copy(0xd3);
  const chosen = await copy(0xd4);
  await freshDevice();
  const restored = await restorePrivateAccount(config, phrase, password, {
    files: [backup.text],
    chosenFile: chosen.text,
    cost,
  });
  track(restored.session);
  expect(restored.session.vault.sealWallet!.notes).toEqual([
    received(0xd3),
    received(0xd4),
  ]);
});

it("restores a pending wallet send without restarting its hold or reopening a mined send", async () => {
  const { session, phrase } = await create();
  const state = session.vault.sealWallet!;
  const note = received(0x66);
  const pending = inFlightRecord(0x60, "submitted");
  pending.notes = [note.cm];
  pending.via = "wallet";
  delete pending.relayer;
  delete pending.transactionHash;
  state.notes.push(note);
  state.inFlight.push(pending);
  await saveVault(session);
  const backup = await exportAccountFile(session, { relayer: true });
  const folder = await exportAccountFile(session);

  // A newer copy carries a receipt for the same action.
  const hash = h32(0xc1);
  state.inFlight = [
    {
      ...pending,
      state: "mined",
      // Ended now: a record that ended a month ago isn't saved (account-compaction.ts).
      updatedAt: Date.now(),
      transactionHash: hash,
    },
  ];
  await saveVault(session);
  const settled = await exportAccountFile(session, { relayer: true });

  async function restore(options: { files?: string[]; chosenFile?: string }) {
    await freshDevice();
    const result = await restorePrivateAccount(config, phrase, password, {
      cost,
      ...options,
    });
    track(result.session);
    expect(result.skipped).toBe(0);
    const { state } = await sealWalletStorage(result.session, SEAL);
    expect(state.notes).toEqual([note]);
    return state.inFlight;
  }

  // The ten-minute grace period starts at the original wallet prompt.
  const until = BigInt(Math.floor(pending.createdAt / 1000)) + 600n;
  for (const source of [
    { files: [backup.text] },
    { chosenFile: folder.text },
  ]) {
    const open = await restore(source);
    expect(open).toEqual([pending]);
    expect(reservedByInFlight(open, until)).toContain(note.cm);
    expect(reservedByInFlight(open, until + 1n).size).toBe(0);
  }
  const final = await restore({
    files: [settled.text, backup.text],
    chosenFile: folder.text,
  });
  expect(final).toEqual([
    expect.objectContaining({
      id: pending.id,
      state: "mined",
      transactionHash: hash,
    }),
  ]);
  expect(reservedByInFlight(final, until).size).toBe(0);
});

it("refuses an account file made with other words", async () => {
  const { session } = await create();
  const { text } = await exportAccountFile(session);
  const other = await prepareNewAccount(config, password, { cost });
  await expect(
    restorePrivateAccount(config, other.phrase, password, {
      chosenFile: text,
      cost,
    }),
  ).rejects.toThrow(/other recovery words/);
  const restored = await restorePrivateAccount(config, other.phrase, password, {
    files: [text],
    cost,
  });
  track(restored.session);
  expect(restored.skippedCopies.get(0)).toMatch(/other recovery words/);
  expect(restored.session.address).toBe(other.id);
  discardNewAccount(other);
});

it("changes the device password with the old one, or with the words when it's forgotten", async () => {
  const { session, account, phrase } = await create();
  await expect(
    changePassword(session, { password: "wrong wrong wrong wrong wrong" }, "x"),
  ).rejects.toBeInstanceOf(WrongPasswordError);
  await changePassword(session, { password }, "second pw", { cost });
  expect(await checkPassword(account.id, "second pw")).toBe(true);
  expect(await checkPassword(account.id, password)).toBe(false);
  await changePassword(session, { phrase }, "third pw", { cost });
  expect(await checkPassword(account.id, "third pw")).toBe(true);
  const other = await prepareNewAccount(config, password, { cost });
  await expect(
    changePassword(session, { phrase: other.phrase }, "x"),
  ).rejects.toThrow("different account");
  discardNewAccount(other);
});

it("rejects an unsupported account access record", async () => {
  const { session, account } = await create();
  const key = `seal:account-access:${account.id}`;
  const saved = JSON.parse((await readAccountStorage(key))!);
  await writeAccountStorage(
    key,
    JSON.stringify({
      ...saved,
      passkey: {
        rpId: "app.example",
        credentialId: "AQID",
        salt: "x".repeat(43),
        wrappedKey: { iv: "y".repeat(16), ciphertext: "z".repeat(64) },
      },
    }),
  );
  await expect(readAccessRecord(account.id)).rejects.toThrow("Unsupported");
  session.releaseLock?.();
});

describe("passkey unlock", () => {
  /** What the app does: a tap makes the passkey, its PRF wraps the key the device key opens. */
  async function turnOn(session: Session, device: DeviceKey) {
    const made = await createPasskey({
      id: session.address,
      name: session.name,
    });
    return savePasskeyUnlock(session, device, made, await newPasskeyPrf(made));
  }
  /** What the unlock screen does: the vault key from the saved passkey. */
  async function passkeyKey(id: string) {
    const record = await readAccessRecord(id);
    return record?.passkey ? passkeyVaultKey(id, record.passkey) : null;
  }

  it("creates an account with only a passkey and restores its words with a new password", async () => {
    const platform = fakePasskeys({ prfAtCreate: true });
    const made = await registerPasskey("Account 1");
    const { session, vaultKey } = await finishPasskeyAccount(
      config,
      "Account 1",
      made,
    );
    track(session);
    const id = session.address;
    const saved = (await readAccessRecord(id))!;
    expect(platform.asserted).toBe(1);
    expect(saved.version).toBe(3);
    expect(saved).not.toHaveProperty("password");
    expect(await passkeyKey(id)).toEqual(vaultKey);
    expect(await checkPassword(id, password)).toBe(false);
    await expect(disablePasskeyUnlock(id)).rejects.toThrow(/only way/);
    expect(await passkeyKey(id)).toEqual(vaultKey);
    const file = await exportAccountFile(session);
    expect(
      await readAccountFile(file.text, session.encryptionKey),
    ).toBeDefined();
    const words = await recoveryPhrase(session);
    session.releaseLock?.();
    await accountLockReleased(session.storageKey);
    const restored = await restorePrivateAccount(config, words, password, {
      cost,
    });
    track(restored.session);
    expect(restored.session.address).toBe(id);
    expect(await checkPassword(id, password)).toBe(true);
    expect(await passkeyKey(id)).toEqual(vaultKey);
    await disablePasskeyUnlock(id);
    expect(await checkPassword(id, password)).toBe(true);
  });

  it("rejects a passkey-only record with a missing passkey or an added password", async () => {
    fakePasskeys();
    const { account, session } = await create();
    await turnOn(session, account.device);
    const saved = (await readAccessRecord(account.id))!;
    const key = `seal:account-access:${account.id}`;
    const mixed = { ...saved, version: 3 };
    await writeAccountStorage(key, JSON.stringify(mixed));
    await expect(readAccessRecord(account.id)).rejects.toThrow("Unsupported");
    await writeAccountStorage(
      key,
      JSON.stringify({ ...mixed, password: undefined, passkey: undefined }),
    );
    await expect(readAccessRecord(account.id)).rejects.toThrow("Unsupported");
  });

  it("a cancelled assertion or missing PRF leaves no new account", async () => {
    const platform = fakePasskeys({ prfAtCreate: true });
    const made = await registerPasskey("Account 1");
    platform.cancelNext = true;
    await expect(
      finishPasskeyAccount(config, "Account 1", made),
    ).rejects.toBeInstanceOf(PasskeyCancelledError);
    expect(await listPrivateAccounts()).toEqual([]);
    fakePasskeys({ prf: false, silent: true });
    const unsupported = await registerPasskey("Account 1");
    await expect(
      finishPasskeyAccount(config, "Account 1", unsupported),
    ).rejects.toBeInstanceOf(PasskeyUnsupportedError);
    expect(await listPrivateAccounts()).toEqual([]);
  });

  it("a shared device password cannot unlock or clear a passkey-only sibling", async () => {
    fakePasskeys();
    const { session, vaultKey } = await finishPasskeyAccount(
      config,
      "Account 1",
      await registerPasskey("Account 1"),
    );
    track(session);
    const other = await create();
    const id = session.address;
    await shareDevicePassword(password, other.account.device);
    expect(
      await openWithDeviceKey(config, id, other.account.device),
    ).toBeNull();
    const check = new RemovalVerification([other.account.id, id]);
    await check.verify({ password });
    expect(check.next).toBe(id);
    await expect(check.verify({ password })).rejects.toBeInstanceOf(
      WrongPasswordError,
    );
    await check.verify({ passkey: (await readAccessRecord(id))!.passkey! });
    await check.requireCurrent("all");
    expect(await passkeyKey(id)).toEqual(vaultKey);
  });

  it("requires a fresh passkey for removal and refuses a disabled wrap", async () => {
    const passkeys = fakePasskeys();
    const { session, account } = await create();
    await turnOn(session, account.device);
    const passkey = (await readAccessRecord(account.id))!.passkey!;
    const check = new RemovalVerification([account.id]);
    passkeys.cancelNext = true;
    await expect(check.verify({ passkey })).rejects.toBeInstanceOf(
      PasskeyCancelledError,
    );
    await expect(check.requireCurrent(account.id)).rejects.toThrow();
    await check.verify({ passkey });
    await check.requireCurrent(account.id);
    await disablePasskeyUnlock(account.id);
    await expect(check.requireCurrent(account.id)).rejects.toThrow("changed");
  });

  it("a record from before passkey unlock reads as is, with passkey unlock off", async () => {
    const { account } = await create();
    expect((await readAccessRecord(account.id))?.passkey).toBeUndefined();
    expect(await passkeyKey(account.id)).toBeNull();
  });

  it("needs the device password, wraps the same vault key, and the password keeps working", async () => {
    const device = fakePasskeys();
    const { session, account, rawKey } = await create();
    await expect(
      checkedDeviceKey(account.id, "not the password at all"),
    ).rejects.toBeInstanceOf(WrongPasswordError);
    await turnOn(session, await checkedDeviceKey(account.id, password));
    expect(device.created).toBe(1);
    const saved = JSON.parse(
      (await readAccountStorage(`seal:account-access:${account.id}`))!,
    );
    // Only the wrap, the passkey's id and its salt: no key, no words.
    expect(Object.keys(saved.passkey).sort()).toEqual([
      "credentialId",
      "salt",
      "version",
      "wrappedKey",
    ]);
    const raw = (await passkeyKey(account.id))!;
    expect(raw).toEqual(rawKey);
    expect(await checkPassword(account.id, password)).toBe(true);
    // It opens the saved copy, as the password does.
    session.releaseLock?.();
    await accountLockReleased(session.storageKey);
    const opened = track(
      await openPrivateAccount(
        config,
        (await readAccessRecord(account.id))!,
        await importVaultKey(raw),
      ),
    );
    expect(opened.address).toBe(account.id);
  });

  it("offered right after creating: the held device key stands in for the password", async () => {
    const passkeys = fakePasskeys();
    const { session, account, rawKey } = await create();
    await turnOn(session, account.device);
    expect(await passkeyKey(account.id)).toEqual(rawKey);
    // Another password's key is refused, and the passkey made for it is dropped.
    const other = await prepareNewAccount(config, "another device pw", {
      cost,
    });
    await expect(turnOn(session, other.device)).rejects.toThrow(
      "device password",
    );
    expect(passkeys.forgotten).toHaveLength(1);
    discardNewAccount(other);
  });

  it("survives a password change and a restore, and goes when turned off", async () => {
    const passkeys = fakePasskeys();
    const { session, account, rawKey, phrase } = await create();
    await turnOn(session, account.device);
    const first = (await readAccessRecord(account.id))!.passkey!;
    // The vault key doesn't change with the password: the same wrap still opens it.
    await changePassword(session, { password }, "second pw", { cost });
    expect((await readAccessRecord(account.id))!.passkey).toEqual(first);
    expect(await passkeyKey(account.id)).toEqual(rawKey);
    await changePassword(session, { phrase }, "third pw", { cost });
    expect(await passkeyKey(account.id)).toEqual(rawKey);
    // Restoring the same words here keeps it: they give the same vault key.
    await restorePrivateAccount(config, phrase, "fourth pw", {
      current: session,
      cost,
    });
    expect((await readAccessRecord(account.id))!.passkey).toEqual(first);
    // Set up again: the new passkey replaces the old one, which the platform may drop.
    await turnOn(session, await checkedDeviceKey(account.id, "fourth pw"));
    const second = (await readAccessRecord(account.id))!.passkey!;
    expect(second.credentialId).not.toBe(first.credentialId);
    expect(passkeys.forgotten).toHaveLength(1);
    await disablePasskeyUnlock(account.id);
    expect((await readAccessRecord(account.id))!.passkey).toBeUndefined();
    expect(await passkeyKey(account.id)).toBeNull();
    expect(passkeys.forgotten).toHaveLength(2);
    expect(await checkPassword(account.id, "fourth pw")).toBe(true);
  });

  it("without PRF nothing is saved, and a cancelled prompt changes nothing", async () => {
    const { session, account } = await create();
    fakePasskeys({ prf: false });
    await expect(turnOn(session, account.device)).rejects.toBeInstanceOf(
      PasskeyUnsupportedError,
    );
    expect((await readAccessRecord(account.id))!.passkey).toBeUndefined();
    const passkeys = fakePasskeys();
    passkeys.cancelNext = true;
    await expect(turnOn(session, account.device)).rejects.toBeInstanceOf(
      PasskeyCancelledError,
    );
    expect((await readAccessRecord(account.id))!.passkey).toBeUndefined();
  });
});

it("backup keys derive from the words: on by default, off when turned off here", async () => {
  const { session, phrase } = await create();
  expect(await backupChoice(session)).toBe("on");
  const root = await deriveRootKeys(phrase);
  const expected = await deriveBackupKeys(root.backupSecret);
  expect(await (await backupKeys(session))?.slot(7)).toBe(
    await expected.slot(7),
  );
  await forgetBackupSecret(session);
  expect(await backupChoice(session)).toBe("off");
  expect(await backupKeys(session)).toBeNull();
});

it("an unlock holds the account's vault key in memory only, until the page leaves or the auto-lock delay", async () => {
  const { account, rawKey, session } = await create();
  vi.stubGlobal("sessionStorage", storage());
  const page = new EventTarget();
  vi.stubGlobal("window", page);
  await rememberUnlock(account.id, rawKey.slice());
  expect(unlockedAccountId()).toBe(account.id);
  const key = await resumeUnlock(account.id);
  expect(key?.extractable).toBe(false);
  // It is this account's vault key: it opens the saved copy.
  const saved = await readAccountStorage(session.storageKey);
  expect((await decryptVault(saved!, key!)).keys.spendKeyHash).toBe(
    session.vault.keys.spendKeyHash,
  );
  // Web Storage keeps only this tab's account address: no key, wrapped or not.
  const stored = Array.from({ length: sessionStorage.length }, (_, i) =>
    sessionStorage.getItem(sessionStorage.key(i)!),
  ).join();
  expect(stored).toBe(account.id);
  // Leaving the page drops the key and what it derived.
  scopeAccountKeyCache(session.vault);
  await rootKeysOf(session.vault);
  page.dispatchEvent(new Event("pagehide"));
  expect(accountKeyCache(session.vault)).toBeUndefined();
  expect(await resumeUnlock(account.id)).toBeNull();
  // The auto-lock delay, with no sign of the person.
  await rememberUnlock(account.id, rawKey.slice());
  setAutoLockMinutes(5);
  scopeAccountKeyCache(session.vault);
  await rootKeysOf(session.vault);
  const later = Date.now() + 6 * 60_000;
  vi.spyOn(Date, "now").mockReturnValue(later);
  expect(await resumeUnlock(account.id)).toBeNull();
  expect(unlockedAccountId()).toBeNull();
  expect(accountKeyCache(session.vault)).toBeUndefined();
  vi.mocked(Date.now).mockRestore();
  await forgetUnlock();
});

it("releases fulfilled and pending root derivations when the open vault changes", async () => {
  const {
    session: { vault },
  } = await create();
  const reopened = { ...vault };
  try {
    scopeAccountKeyCache(vault);
    const former = accountKeyCache(vault)!;
    const root = rootKeysOf(vault);
    expect(rootKeysOf(vault)).toBe(root);
    scopeAccountKeyCache(reopened);
    expect(former.root).toBeUndefined();
    const nextRoot = rootKeysOf(reopened);
    expect(nextRoot).not.toBe(root);
    await expect(nextRoot).resolves.toEqual(await root);
    expect(accountKeyCache(vault)).toBeUndefined();
    expect(accountKeyCache(reopened)?.root).toBe(nextRoot);
  } finally {
    scopeAccountKeyCache();
  }
});

it("marks the backup outdated after account changes, not after a password change", async () => {
  const { session, account } = await create();
  recordBackup(session);
  expect(backupState(session).kind).toBe("current");
  // A sync that reads memos and finds nothing: nothing new to back up.
  session.vault.sealWallet = { ...session.vault.sealWallet!, memosScanned: 9 };
  await saveVault(session);
  expect(backupState(session).kind).toBe("current");
  session.vault.sealWallet!.notes.push(received(0xd5));
  await saveVault(session);
  expect(backupState(session).kind).toBe("outdated");
  recordBackup(session);
  // A new device password changes no backup: files open with the words.
  await changePassword(session, { password }, "another device password", {
    cost,
  });
  expect(backupState(session).kind).toBe("current");
  recordPasswordCheck(account.id, Date.now() - 31 * 86_400_000);
  expect(passwordCheckDue(account.id)).toBe(true);
  recordPasswordCheck(account.id);
  expect(passwordCheckDue(account.id)).toBe(false);
});

it("keeps a backup current when the account is reopened and its finished records age", async () => {
  const { session } = await create();
  const now = Date.now();
  const { chainId, pool } = session.vault.sealWallet!;
  const state = { ...sampleState(), chainId, pool };
  // A cancellation that landed 29 days ago, and a quote whose hold ended an hour ago.
  state.inFlight.push({
    ...inFlightRecord(0xa0, "mined"),
    operation: "split",
    updatedAt: now - 29 * 86_400_000,
    nullifiers: [h32(0x46), h32(0xa1)],
  });
  state.requests[1].until = Math.floor(now / 1000) - 3_600;
  session.vault.sealWallet = state;
  await saveVault(session);
  recordBackup(session);
  const reopened = async () => ({
    ...session,
    vault: await decryptVault(
      (await readAccountStorage(session.storageKey))!,
      session.encryptionKey,
    ),
  });
  // Before: the save left out a landed payment's memo, so the reopened account read "outdated".
  const next = await reopened();
  expect(next.vault.sealWallet!.sent[0].memo).toBeUndefined();
  expect(next.vault.sealWallet!.requests).toHaveLength(2);
  expect(backupState(next).kind).toBe("current");
  // Two days later both are past their cut-offs, and the next save leaves them out.
  vi.spyOn(Date, "now").mockReturnValue(now + 2 * 86_400_000);
  try {
    await saveVault(session);
    const later = await reopened();
    expect(later.vault.sealWallet!.requests).toHaveLength(1);
    expect(later.vault.sealWallet!.intents[0].cancelled).toBe(h32(0xa7));
    expect(backupState(later).kind).toBe("current");
    later.vault.sealWallet!.notes.pop();
    expect(backupState(later).kind).toBe("outdated");
  } finally {
    vi.mocked(Date.now).mockRestore();
  }
});

describe("one device password for every account", () => {
  /** A second account, made while the first is unlocked: it takes the held device key. */
  async function second(device: Parameters<typeof prepareNewAccount>[1]) {
    const account = await prepareNewAccount(config, device, { cost });
    return { account, session: track(await finishNewAccount(account)) };
  }

  it("clears only the verified accounts even if the directory or password changes", async () => {
    const { account, session } = await create();
    const added = await second(account.device);
    const both = new RemovalVerification([account.id, added.account.id]);
    await expect(both.requireCurrent("all")).rejects.toThrow();
    await expect(both.verify({ password: "wrong" })).rejects.toBeInstanceOf(
      WrongPasswordError,
    );
    await expect(both.requireCurrent("all")).rejects.toThrow();
    await both.verify({ password });
    expect(both.next).toBeUndefined();
    await both.requireCurrent("all");

    const single = new RemovalVerification([account.id]);
    await single.verify({ password });
    await single.requireCurrent(account.id);
    await expect(single.requireCurrent(added.account.id)).rejects.toThrow();
    await expect(single.requireCurrent("all")).rejects.toThrow();

    // An account added elsewhere while an earlier confirmation was open.
    await second(account.device);
    await expect(both.requireCurrent("all")).rejects.toThrow();
    await changePassword(session, { password }, "different password", { cost });
    await expect(single.requireCurrent(account.id)).rejects.toThrow("changed");
  });

  it("requires a separate check for an older account with its own password", async () => {
    const first = await create();
    const other = await second("a separate device password");
    const check = new RemovalVerification([first.account.id, other.account.id]);
    await check.verify({ password });
    expect(check.next).toBe(other.account.id);
    await expect(check.requireCurrent("all")).rejects.toThrow();
    await check.verify({ password: "a separate device password" });
    await check.consume("all");
    await expect(check.consume("all")).rejects.toThrow();
  });

  it("wraps new and restored accounts under the device key, so one unlock opens them all", async () => {
    const first = await create();
    const added = await second(first.account.device);
    const [one, two] = await Promise.all([
      readAccessRecord(first.account.id),
      readAccessRecord(added.account.id),
    ]);
    expect(sameKdf(one!.password!.kdf, two!.password!.kdf)).toBe(true);
    // A restore while unlocked takes it too.
    const words = (await prepareNewAccount(config, "unused", { cost })).phrase;
    const restored = await restorePrivateAccount(
      config,
      words,
      first.account.device,
    );
    track(restored.session);
    restored.vaultKey.fill(0);
    const three = await readAccessRecord(restored.session.address);
    expect(sameKdf(three!.password!.kdf, one!.password!.kdf)).toBe(true);
    // The device password opens each of them.
    for (const id of [
      first.account.id,
      added.account.id,
      restored.session.address,
    ])
      expect(await checkPassword(id, password)).toBe(true);
    // And while locked, a new account is checked against it: a wrong one is refused.
    await expect(
      deviceKeyFromPassword("not the password at all"),
    ).rejects.toBeInstanceOf(WrongPasswordError);
    const key = await deviceKeyFromPassword(password);
    expect(sameKdf(key.kdf, one!.password!.kdf)).toBe(true);
  });

  it("switches with the key an unlock held: no password", async () => {
    const first = await create();
    const added = await second(first.account.device);
    for (const session of sessions.splice(0)) {
      session.releaseLock?.();
      await accountLockReleased(session.storageKey);
    }
    const unlocked = await unlockPrivateAccount(config, first.account.id, {
      password,
    });
    track(unlocked.session);
    const opened = await openWithDeviceKey(
      config,
      added.account.id,
      unlocked.device,
    );
    expect(opened?.session.address).toBe(added.account.id);
    track(opened!.session);
    opened!.vaultKey.fill(0);
    unlocked.vaultKey.fill(0);
  });

  it("moves an account that kept its own salt or password to the device key", async () => {
    const first = await create();
    // Saved before accounts shared one: the same password under its own salt, and another
    // account with a password of its own.
    const sameWords = await prepareNewAccount(config, password, { cost });
    track(await finishNewAccount(sameWords));
    const own = await prepareNewAccount(config, "a password of its own", {
      cost,
    });
    track(await finishNewAccount(own));
    const device = first.account.device;
    expect(await openWithDeviceKey(config, own.id, device)).toBeNull();
    expect(await shareDevicePassword(password, device)).toBe(1);
    const moved = await readAccessRecord(sameWords.id);
    expect(sameKdf(moved!.password!.kdf, device.kdf)).toBe(true);
    // The other one moves the first time its own password opens it.
    const ownRecord = await readAccessRecord(own.id);
    expect(sameKdf(ownRecord!.password!.kdf, device.kdf)).toBe(false);
    await adoptDeviceKey(own.id, own.rawKey, device);
    expect(await checkPassword(own.id, password)).toBe(true);
    expect(await checkPassword(own.id, "a password of its own")).toBe(false);
  });

  it("a password change re-wraps every account under the new password", async () => {
    const first = await create();
    const added = await second(first.account.device);
    const next = await changePassword(
      first.session,
      { password },
      "a brand new device password",
      {
        cost,
      },
    );
    for (const id of [first.account.id, added.account.id]) {
      expect(await checkPassword(id, "a brand new device password")).toBe(true);
      expect(await checkPassword(id, password)).toBe(false);
      expect(
        sameKdf((await readAccessRecord(id))!.password!.kdf, next.kdf),
      ).toBe(true);
    }
  });

  it("holds the device key with the unlock, and drops both on lock", async () => {
    const { account, rawKey } = await create();
    await rememberUnlock(account.id, rawKey);
    holdDeviceKey(account.device);
    expect(heldDeviceKey()).toBe(account.device);
    await forgetUnlock(account.id);
    expect(heldDeviceKey()).toBeNull();
  });
});

it("opens the device copy with the words of its own account only", async () => {
  const { account, phrase, rawKey } = await create();
  expect(await unlockWithWords(account.id, phrase)).toEqual(rawKey);
  const other = await prepareNewAccount(config, password, { cost });
  await expect(unlockWithWords(account.id, other.phrase)).rejects.toThrow(
    "different account",
  );
  discardNewAccount(other);
});

it("keeps the words in the vault, and no pool history", async () => {
  const { session, phrase, rawKey } = await create();
  expect(vaultWords(session.vault)).toBe(phrase);
  const saved = await decryptVault(
    (await readAccountStorage(session.storageKey))!,
    await importVaultKey(rawKey),
  );
  expect(saved.sealWallet).toEqual(
    emptyPositionWalletState(BigInt(config.chainId), POOL),
  );
});

it("rejects account files outside the supported proof stack", async () => {
  const phrase = `${"abandon ".repeat(23)}art`;
  const text = JSON.stringify({ format: "seal-account", stack: "unknown" });
  const { vaultKey } = await deriveRootKeys(phrase);
  await expect(
    readAccountFile(text, await importVaultKey(vaultKey)),
  ).rejects.toBeInstanceOf(UnsupportedAccountFormatError);
  await expect(
    restorePrivateAccount(config, phrase, password, { cost, chosenFile: text }),
  ).rejects.toBeInstanceOf(UnsupportedAccountFormatError);
  // A backup copy of it is left out, and the restore goes on.
  const { session, skipped } = await restorePrivateAccount(
    config,
    phrase,
    password,
    { cost, files: [text] },
  );
  track(session);
  expect(skipped).toBe(1);
});

describe("one account at the same pool address on Ethereum and Base", () => {
  const ethereum = validateConfig(ethereumRecord);
  const base = validateConfig(baseRecord);
  const sepolia = validateConfig(sepoliaRecord);
  const note = received(0x66);
  const pending = inFlightRecord(0x60, "submitted");

  async function close(session: Session) {
    session.releaseLock?.();
    await accountLockReleased(session.storageKey);
  }

  async function open(network: Config, id: string) {
    const { session } = await unlockPrivateAccount(network, id, { password });
    return track(session);
  }

  it("keeps a checked PDF when first opening another network, without copying its notes", async () => {
    const first = await prepareNewAccount(ethereum, password, { cost });
    const eth = track(await finishNewAccount(first));
    eth.vault.sealWallet!.notes.push(note);
    eth.vault.recoverySavedAt = 123456;
    await verifyRecoveryCode(eth, recoverySetupCode(first.id, 123456));
    const checked = eth.vault.recoveryVerifiedAt;
    await close(eth);

    const second = await open(base, first.id);
    expect(second.vault.recoveryVerifiedAt).toBe(checked);
    expect(depositGate(second.vault)).toBeUndefined();
    expect(second.vault.sealWallet).toEqual(
      emptyPositionWalletState(8453n, base.pool),
    );
    await close(second);
    expect((await open(ethereum, first.id)).vault.sealWallet!.notes).toEqual([
      note,
    ]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("accepts the latest pending PDF across existing copies and never treats saving as verification", async () => {
    const first = await prepareNewAccount(ethereum, password, { cost });
    const eth = track(await finishNewAccount(first));
    eth.vault.recoverySavedAt = 123456;
    await saveVault(eth);
    await close(eth);

    const second = await open(base, first.id);
    expect(second.vault.recoverySavedAt).toBe(123456);
    expect(depositGate(second.vault)).toBeDefined();
    second.vault.recoverySavedAt = 123457;
    await saveVault(second);
    await close(second);

    const reopened = await open(ethereum, first.id);
    expect(reopened.vault.recoverySavedAt).toBe(123457);
    expect(depositGate(reopened.vault)).toBeDefined();
    await verifyRecoveryCode(reopened, recoverySetupCode(first.id, 123457));
    await close(reopened);
    const existing = await open(base, first.id);
    expect(depositGate(existing.vault)).toBeUndefined();
    await close(existing);
    // The local copy now holds the check even if its sibling becomes unreadable.
    await writeAccountStorage(eth.storageKey, "damaged");
    expect(depositGate((await open(base, first.id)).vault)).toBeUndefined();
    await expect(open(ethereum, first.id)).rejects.toThrow();
    expect(await readAccountStorage(eth.storageKey)).toBe("damaged");
  });

  it("keeps other accounts and unreadable copies out of the recovery check", async () => {
    const first = await prepareNewAccount(base, password, { cost });
    const confirmed = track(await finishNewAccount(first));
    confirmed.vault.recoverySavedAt = 123456;
    await verifyRecoveryCode(confirmed, recoverySetupCode(first.id, 123456));
    await close(confirmed);

    const next = await prepareNewAccount(ethereum, password, { cost });
    const unchecked = track(await finishNewAccount(next));
    await close(unchecked);
    const other = await open(base, next.id);
    expect(depositGate(other.vault)).toBeDefined();
    await close(other);
    await writeAccountStorage(
      other.storageKey,
      (await readAccountStorage(confirmed.storageKey))!,
    );
    expect(depositGate((await open(ethereum, next.id)).vault)).toBeDefined();
    await expect(open(base, next.id)).rejects.toThrow(/doesn’t match/);
  });

  async function restore(network: Config, phrase: string, chosenFile: string) {
    await freshDevice();
    const { session, skipped } = await restorePrivateAccount(
      network,
      phrase,
      password,
      {
        cost,
        chosenFile,
      },
    );
    expect(skipped).toBe(0);
    return track(session);
  }

  // Use an identical commitment and position on the two chains. Only the
  // Ethereum note is reserved by a pending spend. Each also has a unique note.
  async function bothChains() {
    expect(ethereum.pool).toBe(base.pool);
    const phrase = createRootPhrase();
    const first = await prepareNewAccount(ethereum, password, { cost, phrase });
    const id = first.id;
    const eth = track(await finishNewAccount(first));
    eth.vault.sealWallet!.notes.push(note, received(0x11));
    eth.vault.sealWallet!.inFlight.push(pending);
    await saveVault(eth);
    const early = await exportAccountFile(eth);
    await close(eth);

    const second = await open(base, id);
    expect(second.storageKey).not.toBe(eth.storageKey);
    expect(second.vault.sealWallet).toEqual(
      emptyPositionWalletState(8453n, base.pool),
    );
    second.vault.sealWallet!.notes.push(note, received(0x22));
    await saveVault(second);
    const file = await exportAccountFile(second);
    await close(second);
    return { id, phrase, file: file.text, early: early.text };
  }

  function check(session: Session, network: Config) {
    const state = session.vault.sealWallet!;
    expect(state.chainId).toBe(String(network.chainId));
    expect(state.pool).toBe(network.pool.toLowerCase());
    const eth = network.chainId === 1;
    expect(state.notes).toHaveLength(2);
    expect(state.notes).toEqual(
      expect.arrayContaining([note, received(eth ? 0x11 : 0x22)]),
    );
    expect(state.inFlight).toEqual(eth ? [pending] : []);
    expect(
      reservedByInFlight(state.inFlight, pending.deadline).has(note.cm),
    ).toBe(eth);
  }

  for (const [first, second] of [
    [ethereum, base],
    [base, ethereum],
  ]) {
    it(`restores on ${first.chainName} and preserves the unopened network on re-export`, async () => {
      const { phrase, file, id } = await bothChains();
      const restored = await restore(first, phrase, file);
      check(restored, first);
      const copy = await exportAccountFile(restored);
      expect(
        (await readAccountFile(copy.text, restored.encryptionKey)).document
          .pools,
      ).toHaveLength(2);

      // Move to a fresh device again, before the other network has ever opened.
      const other = await restore(second, phrase, copy.text);
      check(other, second);
      await close(other);
      check(await open(first, id), first);
      expect(fetch).not.toHaveBeenCalled();
    });

    it(`merges older and duplicate backups on ${first.chainName} without crossing chains`, async () => {
      const { phrase, early, file, id } = await bothChains();
      await freshDevice();
      const restored = await restorePrivateAccount(first, phrase, password, {
        cost,
        files: [file, early, file],
        chosenFile: early,
      });
      expect(restored.skipped).toBe(0);
      check(track(restored.session), first);
      await close(restored.session);
      const other = await open(second, id);
      check(other, second);
      await saveVault(other);
      await close(other);
      check(await open(first, id), first);
    });
  }

  it("starts Base empty with an Ethereum-only backup and preserves the Ethereum spend when adding Base", async () => {
    const { phrase, early, id } = await bothChains();
    const added = await restore(base, phrase, early);
    expect(added.vault.sealWallet).toEqual(
      emptyPositionWalletState(8453n, base.pool),
    );
    added.vault.sealWallet!.notes.push(received(0x44));
    await saveVault(added);
    const updated = await exportAccountFile(added);
    const original = await restore(ethereum, phrase, updated.text);
    check(original, ethereum);
    await close(original);
    const again = await open(base, id);
    expect(again.vault.sealWallet!.notes).toEqual([received(0x44)]);
    expect(again.vault.sealWallet!.inFlight).toEqual([]);
  });

  it("combines separate Ethereum and Base exports restored one at a time", async () => {
    const { phrase, early, id } = await bothChains();
    await freshDevice();
    const isolated = track(
      (await restorePrivateAccount(base, phrase, password, { cost })).session,
    );
    isolated.vault.sealWallet!.notes.push(note, received(0x22));
    await saveVault(isolated);
    const single = await exportAccountFile(isolated);
    expect(
      (await readAccountFile(single.text, isolated.encryptionKey)).document
        .pools,
    ).toHaveLength(1);

    const first = await restore(ethereum, phrase, early);
    check(first, ethereum);
    await close(first);
    const merged = track(
      (
        await restorePrivateAccount(ethereum, phrase, password, {
          cost,
          chosenFile: single.text,
        })
      ).session,
    );
    check(merged, ethereum);
    const joined = await exportAccountFile(merged);
    const second = await restore(base, phrase, joined.text);
    check(second, base);
    await close(second);
    check(await open(ethereum, id), ethereum);
  });

  it("keeps both mainnet entries when the first restore is on Sepolia", async () => {
    const { phrase, file, id } = await bothChains();
    const testnet = await restore(sepolia, phrase, file);
    expect(testnet.vault.sealWallet).toEqual(
      emptyPositionWalletState(11155111n, sepolia.pool),
    );
    testnet.vault.sealWallet!.notes.push(received(0x33));
    const backup = await exportAccountFile(testnet, { relayer: true });
    const { document } = await readAccountFile(
      backup.text,
      testnet.encryptionKey,
    );
    expect(document.pools.map((p) => p.chainId).sort()).toEqual([
      "1",
      "11155111",
      "8453",
    ]);

    await freshDevice();
    const first = track(
      (
        await restorePrivateAccount(base, phrase, password, {
          cost,
          files: [backup.text],
        })
      ).session,
    );
    check(first, base);
    await close(first);
    const other = await open(ethereum, id);
    check(other, ethereum);
    await close(other);
    expect((await open(sepolia, id)).vault.sealWallet!.notes).toEqual([
      received(0x33),
    ]);
  });
});

describe("an account on two deployments", () => {
  async function onBoth() {
    const { session, phrase, rawKey, account } = await create();
    session.vault.sealWallet!.notes.push(received(0xe1));
    await saveVault(session);
    session.releaseLock?.();
    await accountLockReleased(session.storageKey);
    const other = await unlockPrivateAccount(elsewhere, account.id, {
      password,
    });
    track(other.session);
    expect(other.session.vault.sealWallet!.pool).toBe(ELSEWHERE.pool);
    other.session.vault.sealWallet!.notes.push(received(0xe2));
    await saveVault(other.session);
    return { here: session, there: other.session, phrase, rawKey, account };
  }

  it("exports one file that holds both pools' records, from either", async () => {
    const { there, rawKey } = await onBoth();
    const { text } = await exportAccountFile(there);
    const { document } = await readAccountFile(
      text,
      await importVaultKey(rawKey),
    );
    expect(
      document.pools.map((p) => [p.chainId, p.state.notes.map((n) => n.cm)]),
    ).toEqual(
      expect.arrayContaining([
        ["11155111", [h32(0xe1)]],
        ["1", [h32(0xe2)]],
      ]),
    );
    expect(document.name).toBe("Private account");
  });

  it("restores both: this deployment's at once, the other's when it opens", async () => {
    const { there, phrase, account } = await onBoth();
    const { text } = await exportAccountFile(there);
    await freshDevice();
    const restored = await restorePrivateAccount(config, phrase, password, {
      cost,
      chosenFile: text,
    });
    track(restored.session);
    expect(restored.session.vault.sealWallet!.notes).toEqual([received(0xe1)]);
    const waiting = await registryEntries(
      account.id,
      restored.session.encryptionKey,
    );
    expect(waiting.map((p) => p.chainId)).toEqual(["1"]);
    // An export before the other deployment opens still carries its records.
    const again = await exportAccountFile(restored.session);
    const { document } = await readAccountFile(
      again.text,
      restored.session.encryptionKey,
    );
    expect(document.pools).toHaveLength(2);
    restored.session.releaseLock?.();
    await accountLockReleased(restored.session.storageKey);
    const opened = await unlockPrivateAccount(elsewhere, account.id, {
      password,
    });
    track(opened.session);
    expect(opened.session.vault.sealWallet!.notes).toEqual([received(0xe2)]);
    await saveVault(opened.session);
    expect(
      await registryEntries(account.id, opened.session.encryptionKey),
    ).toEqual([]);
    expect(
      await readAccountStorage(accountBundleStorageKey(account.id)),
    ).not.toBeNull();
  });
});

it("refuses a relayer backup larger than its fixed size, never a file", async () => {
  const { session } = await create();
  session.vault.sealWallet = {
    ...sampleState({ proofBytes: 300_000 }),
    chainId: String(config.chainId),
    pool: POOL,
  };
  await saveVault(session);
  await expect(exportAccountFile(session, { relayer: true })).rejects.toThrow(
    /backup/i,
  );
  const { text } = await exportAccountFile(session);
  expect(text.length).toBeGreaterThan(1_048_576);
}, 30_000);

describe("a restore into the open account", () => {
  it("keeps what only the backup held when the wallet saves its older state after it", async () => {
    const { session, phrase } = await create();
    session.vault.sealWallet!.notes.push(received(0xf1));
    await saveVault(session);
    const backup = (await exportAccountFile(session)).text;
    session.vault.sealWallet!.notes = [];
    await saveVault(session);
    // A wallet built before the restore; its sync is under way.
    const storage = await sealWalletStorage(session, SEAL);
    expect(storage.words).toBe(phrase);
    const syncing = structuredClone(storage.state);
    syncing.notes.push(received(0xf2));
    const restored = await restorePrivateAccount(config, phrase, password, {
      current: session,
      files: [backup],
      cost,
    });
    expect(restored.session).toBe(session);
    expect(session.vault.sealWallet!.notes).toEqual([received(0xf1)]);
    await storage.save(syncing);
    const cms = (state?: PositionWalletState) =>
      state?.notes.map((n) => n.cm).sort();
    expect(cms(session.vault.sealWallet)).toEqual([h32(0xf1), h32(0xf2)]);
    // A wallet built after it starts from the merged state, and saves over it.
    const after = await sealWalletStorage(session, SEAL);
    expect(cms(after.state)).toEqual([h32(0xf1), h32(0xf2)]);
    after.state.announced = [];
    await after.save(after.state);
    expect(cms(session.vault.sealWallet)).toEqual([h32(0xf1), h32(0xf2)]);
  });

  it("keeps a wallet's own removal when it saves after another writer", async () => {
    const { session } = await create();
    session.vault.sealWallet = {
      ...sampleState(),
      chainId: String(config.chainId),
      pool: POOL,
    };
    await saveVault(session);
    const first = await sealWalletStorage(session, SEAL);
    const second = await sealWalletStorage(session, SEAL);
    // The second wallet adds a note; the first, unaware, imports the announced payment.
    const added = structuredClone(second.state);
    added.notes.push(received(0xf3));
    await second.save(added);
    const imported = structuredClone(first.state);
    imported.announced = [];
    await first.save(imported);
    expect(session.vault.sealWallet!.announced).toEqual([]);
    expect(session.vault.sealWallet!.notes.map((n) => n.cm)).toContain(
      h32(0xf3),
    );
  });
});

describe("a pool deployed again at a new address (a fork's restart)", () => {
  const AGAIN = {
    chainId: 11155111,
    pool: "0x00000000000000000000000000000000000000a2",
  };
  /** The same deployment (chain and storage context), its pool at another address. */
  const redeployed = { ...config, sealPool: AGAIN } as unknown as Config;
  const notesOf = (pools: { pool: string; state: PositionWalletState }[]) =>
    Object.fromEntries(
      pools.map((p) => [p.pool, p.state.notes.map((n) => n.cm)]),
    );

  it("opens the new pool empty and keeps the old pool's state for an export", async () => {
    const { session, account, rawKey } = await create();
    session.vault.sealWallet!.notes.push(received(0xd1));
    await saveVault(session);
    session.releaseLock?.();
    await accountLockReleased(session.storageKey);

    const opened = await unlockPrivateAccount(redeployed, account.id, {
      password,
    });
    track(opened.session);
    expect(opened.session.storageKey).toBe(session.storageKey);
    expect(opened.session.vault.sealWallet).toEqual(
      emptyPositionWalletState(BigInt(AGAIN.chainId), AGAIN.pool),
    );
    const aside = await registryEntries(
      account.id,
      opened.session.encryptionKey,
    );
    expect(notesOf(aside)).toEqual({ [POOL]: [h32(0xd1)] });
    expect(aside[0].deployment).toBeUndefined();
    // The wallet opens on it, and its saves keep the old pool's entry.
    const wallet = await sealWalletStorage(opened.session, AGAIN);
    expect(wallet.state.notes).toEqual([]);
    wallet.state.notes.push(received(0xd2));
    await wallet.save(wallet.state);
    expect(
      notesOf(await registryEntries(account.id, opened.session.encryptionKey)),
    ).toEqual({ [POOL]: [h32(0xd1)] });
    const { text } = await exportAccountFile(opened.session);
    const { document } = await readAccountFile(
      text,
      await importVaultKey(rawKey),
    );
    expect(notesOf(document.pools)).toEqual({
      [POOL]: [h32(0xd1)],
      [AGAIN.pool]: [h32(0xd2)],
    });

    // Back on the first pool, its state comes back from the registry.
    opened.session.releaseLock?.();
    await accountLockReleased(opened.session.storageKey);
    const back = await unlockPrivateAccount(config, account.id, { password });
    track(back.session);
    expect(back.session.vault.sealWallet!.pool).toBe(POOL);
    expect(back.session.vault.sealWallet!.notes).toEqual([received(0xd1)]);
    expect(
      notesOf(await registryEntries(account.id, back.session.encryptionKey)),
    ).toEqual({ [AGAIN.pool]: [h32(0xd2)] });
  });

  it("moves another pool's state of the open account aside when its wallet opens", async () => {
    const { session, account } = await create();
    session.vault.sealWallet!.notes.push(received(0xd3));
    await saveVault(session);
    const wallet = await sealWalletStorage(session, AGAIN);
    expect(wallet.state).toEqual(
      emptyPositionWalletState(BigInt(AGAIN.chainId), AGAIN.pool),
    );
    expect(session.vault.sealWallet!.pool).toBe(AGAIN.pool);
    expect(
      notesOf(await registryEntries(account.id, session.encryptionKey)),
    ).toEqual({ [POOL]: [h32(0xd3)] });
    // The vault is saved with the new pool, after the registry holds the old one.
    const saved = await decryptVault(
      (await readAccountStorage(session.storageKey))!,
      session.encryptionKey,
    );
    expect(saved.sealWallet!.pool).toBe(AGAIN.pool);
    // Opening it again changes nothing.
    const again = await sealWalletStorage(session, AGAIN);
    expect(again.state.pool).toBe(AGAIN.pool);
    expect(
      notesOf(await registryEntries(account.id, session.encryptionKey)),
    ).toEqual({ [POOL]: [h32(0xd3)] });
  });

  it("restores a file written before the pool was deployed again", async () => {
    const { session, phrase, account } = await create();
    session.vault.sealWallet!.notes.push(received(0xd4));
    await saveVault(session);
    const { text } = await exportAccountFile(session);
    await freshDevice();
    const restored = await restorePrivateAccount(redeployed, phrase, password, {
      cost,
      chosenFile: text,
    });
    track(restored.session);
    expect(restored.session.vault.sealWallet!.pool).toBe(AGAIN.pool);
    expect(restored.session.vault.sealWallet!.notes).toEqual([]);
    expect(
      notesOf(
        await registryEntries(account.id, restored.session.encryptionKey),
      ),
    ).toEqual({ [POOL]: [h32(0xd4)] });
  });
});
