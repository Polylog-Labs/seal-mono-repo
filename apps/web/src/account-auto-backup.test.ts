import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  exportAccountFile,
  finishNewAccount,
  prepareNewAccount,
  readAccountFile,
} from "./private-account";
import { KDF_LIMITS, parseSealedAccountFile } from "./account-file";
import { forgetBackupSecret, enableAutoBackup } from "./account-backup-keys";
import {
  backupCurrent,
  backupState,
  recordBackup,
} from "./account-backup-status";
import {
  autoBackupStatus,
  incomingPayments,
  kickAutoBackup,
  markBackupRestorePending,
  relayerInterval,
  startAutoBackup,
} from "./account-auto-backup";
import {
  backupTargets,
  fetchAllBackups,
  uploadBackup,
} from "./account-backup-relayer";
import { writeFolderBackup } from "./account-folder-backup";
import { accountLockReleased, saveVault, vaultOfEntry } from "./storage";
import { importedPhrase, withoutWallet } from "./ethereum-wallets";
import { saveWallets } from "./app-wallet";
import { upsertContact } from "./contacts";
import { paymentAddress } from "./files";
import { createRootPhrase, deriveRootKeys } from "./account-root";
import { emptyPositionWalletState } from "@seal-pool/sdk/stark";
import { backupNeed } from "./backup-need";
import type { Config, Session } from "./types";

vi.mock("./account-backup-relayer", async (original) => ({
  ...(await original<typeof import("./account-backup-relayer")>()),
  fetchAllBackups: vi.fn(),
  backupRelayers: vi.fn(async () => [
    "https://relay.example",
    "https://other.example",
  ]),
  backupTargets: vi.fn((_config: unknown, relayers: string[]) =>
    relayers.slice(1),
  ),
  uploadBackup: vi.fn(async () => ({
    index: 0,
    stored: ["https://other.example"],
    missed: [],
    stale: false,
  })),
}));
vi.mock("./account-folder-backup", () => ({
  folderBackupSupported: () => true,
  backupFolder: vi.fn(async () => ({
    handle: {},
    name: "SEAL",
    chosenAt: 1,
    writer: "desktop",
  })),
  folderPermission: vi.fn(async () => "granted"),
  writeFolderBackup: vi.fn(async () => {}),
}));
const store = { read: vi.fn(async () => null), write: vi.fn(async () => {}) };

const config = {
  version: 1,
  chainId: 11155111,
  deploymentId: "auto-backup-test",
} as Config;
const password = "maple orbit kettle violin harbor canyon";
let session: Session;
let stop = () => {};
beforeEach(async () => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    get length() {
      return values.size;
    },
    key: (i: number) => [...values.keys()][i] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  });
  vi.stubGlobal("navigator", {
    storage: { persist: vi.fn(async () => true) },
    locks: {
      request: (
        _name: string,
        _options: unknown,
        action: (lock: object) => unknown,
      ) => Promise.resolve(action({})),
    },
  });
  vi.mocked(uploadBackup).mockClear();
  vi.mocked(writeFolderBackup).mockClear();
  const account = await prepareNewAccount(config, password, {
    cost: { memoryKiB: KDF_LIMITS.minMemoryKiB, passes: 1 },
  });
  session = await finishNewAccount(account);
});
afterEach(async () => {
  stop();
  session.releaseLock?.();
  await accountLockReleased(session.storageKey);
  vi.unstubAllGlobals();
});

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const HOURS = 3_600_000;

it("waits 6 to 24 hours between copies, at random", () => {
  expect(relayerInterval(0)).toBe(6 * HOURS);
  expect(relayerInterval(1)).toBe(24 * HOURS);
  expect(relayerInterval(0.5)).toBe(15 * HOURS);
});

it("keeps the folder current after each change, and the relayer copy on its own schedule", async () => {
  await forgetBackupSecret(session);
  stop = startAutoBackup(config, session, {
    relayer: () => 10 ** 9,
    soon: () => 5,
    folder: 5,
    tick: 10,
    store,
  });
  // The folder is written right away; the relayer waits while backup is off here.
  await vi.waitFor(() => expect(writeFolderBackup).toHaveBeenCalledTimes(1));
  expect(uploadBackup).not.toHaveBeenCalled();
  expect(navigator.storage.persist).toHaveBeenCalled();
  const [, id, writer, exportedAt, text] =
    vi.mocked(writeFolderBackup).mock.calls[0];
  expect(writer).toBe("desktop");
  expect(exportedAt).toBeGreaterThan(0);
  expect(id).toBe(session.address);
  // What lands in the folder is the account file, encrypted under the words' vault key.
  expect(parseSealedAccountFile(text).stack).toBe("hash-based");
  expect(backupState(session, "folder").kind).toBe("current");
  expect(backupCurrent(session)).toBe(true);

  // Turning it on sends the first copy at once, to the relayers that didn't carry actions.
  await enableAutoBackup(session);
  await vi.waitFor(() => expect(uploadBackup).toHaveBeenCalledTimes(1));
  const [keys, uploaded, relayers] = vi.mocked(uploadBackup).mock.calls[0];
  expect(await keys.slot(0)).toMatch(/^[0-9a-f]{64}$/);
  expect(parseSealedAccountFile(uploaded).format).toBe("seal-account");
  expect(backupTargets).toHaveBeenCalled();
  expect(relayers).toEqual(["https://other.example"]);
  await vi.waitFor(() =>
    expect(backupState(session, "relayer").kind).toBe("current"),
  );

  expect(backupState(session, "relayer")).toMatchObject({
    singleDestination: true,
  });
  expect(backupState(session, "folder")).not.toHaveProperty(
    "singleDestination",
  );

  // A change writes a folder generation; the relayer copy waits for its time.
  const address = paymentAddress({
    ...(await deriveRootKeys(createRootPhrase())),
  });
  session.vault.contacts = upsertContact([], address, config.chainId, "Ada", 1);
  await saveVault(session);
  await vi.waitFor(() => expect(writeFolderBackup).toHaveBeenCalledTimes(2));
  await pause(60);
  expect(uploadBackup).toHaveBeenCalledTimes(1);
  expect(backupState(session, "relayer")).toMatchObject({
    kind: "outdated",
    singleDestination: true,
  });
  // A second confirmed destination clears the warning on the next successful save.
  vi.mocked(uploadBackup).mockResolvedValueOnce({
    index: 1,
    stored: ["https://one.example", "https://two.example"],
    missed: [],
    stale: false,
  });
  kickAutoBackup(session, "relayer", true);
  await vi.waitFor(() => expect(uploadBackup).toHaveBeenCalledTimes(2));

  await vi.waitFor(() =>
    expect(backupState(session, "relayer")).toMatchObject({ kind: "current" }),
  );
  expect(backupState(session, "relayer")).not.toHaveProperty(
    "singleDestination",
  );

  stop();
  session.vault.contacts = [];
  await saveVault(session);
  kickAutoBackup(session, "relayer", true);
  await pause(30);
  expect(uploadBackup).toHaveBeenCalledTimes(2);
});

it("refreshes encrypted folder copies when wallets are added or removed", async () => {
  session.vault.sealWallet = emptyPositionWalletState(
    BigInt(config.chainId),
    "0x" + "a1".repeat(20),
  );
  await forgetBackupSecret(session);
  stop = startAutoBackup(config, session, { folder: 5, store });
  const copies = vi.mocked(writeFolderBackup).mock.calls;
  const latest = async (count: number) => {
    await vi.waitFor(() => expect(copies.length).toBe(count));
    const { document } = await readAccountFile(
      copies[count - 1][4],
      session.encryptionKey,
    );
    expect(backupState(session, "folder").kind).toBe("current");
    return vaultOfEntry(session.vault, document.pools[0]).ethereumWallets;
  };
  expect(await latest(1)).toBeUndefined();

  // Import a separate, disposable wallet. Its phrase cannot be recovered
  // from the SEAL account's own recovery words.
  const wallet = importedPhrase(createRootPhrase(), 0);
  await saveWallets(session, [wallet]);
  const added = (await latest(2))?.[0];
  expect(added?.phrase === wallet.phrase).toBe(true);

  await saveWallets(session, withoutWallet([wallet], wallet.address));
  const removed = (await latest(3))?.[0];
  expect(removed?.removedAt).toBeDefined();
  expect(removed?.phrase).toBeUndefined();
  expect(uploadBackup).not.toHaveBeenCalled();
});

it("uploads on schedule whether or not anything changed: a cover copy looks like any other", async () => {
  stop = startAutoBackup(config, session, {
    relayer: () => 40,
    soon: () => 5,
    folder: 5,
    tick: 10,
    store,
  });
  // At least three copies: one every 40 ms, so a slow check may see more.
  await vi.waitFor(
    () =>
      expect(vi.mocked(uploadBackup).mock.calls.length).toBeGreaterThanOrEqual(
        3,
      ),
    { timeout: 2_000 },
  );
  const files = vi
    .mocked(uploadBackup)
    .mock.calls.map(([, text]) => parseSealedAccountFile(text));
  expect(files.every((f) => f.format === "seal-account")).toBe(true);
});

it("sends a copy soon after a payment to this account is first seen", async () => {
  const wallet = emptyPositionWalletState(1n, "0x" + "a1".repeat(20));
  session.vault.sealWallet = wallet;
  await saveVault(session);
  stop = startAutoBackup(config, session, {
    relayer: () => 10 ** 9,
    soon: () => 5,
    folder: 5,
    tick: 10,
    store,
  });
  await vi.waitFor(() => expect(uploadBackup).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(writeFolderBackup).toHaveBeenCalled());
  // A save with nothing new for this account: no copy.
  await saveVault(session);
  await pause(40);
  expect(uploadBackup).toHaveBeenCalledTimes(1);
  wallet.notes.push({
    position: "0x" + "10".repeat(32),
    shares: "3",
    cm: "0x" + "11".repeat(32),
    blind: [1, 2, 3, 4, 5, 6, 7],
    source: "received",
  });
  expect(incomingPayments(session.vault).size).toBe(1);
  await saveVault(session);
  await vi.waitFor(() => expect(uploadBackup).toHaveBeenCalledTimes(2));
  // Seen once is enough: the next save of the same payment doesn't send another.
  await saveVault(session);
  await pause(40);
  expect(uploadBackup).toHaveBeenCalledTimes(2);
});

it("counts received, direct, payment-link and saved RFQ notes", () => {
  const note = (byte: number, source: string) => ({
    position: "0x" + "10".repeat(32),
    shares: "1",
    cm: "0x" + byte.toString(16).repeat(64),
    blind: [1, 2, 3, 4, 5, 6, 7],
    source,
  });
  const vault = {
    sealWallet: {
      ...emptyPositionWalletState(1n, "0x" + "a1".repeat(20)),
      notes: [
        note(1, "received"),
        note(2, "direct"),
        note(3, "link"),
        note(4, "rfq"),
      ],
    },
  } as unknown as Session["vault"];
  // A saved RFQ note paid a `request.rho` precommitment, which the words can't rebuild.
  expect([...incomingPayments(vault)].sort()).toEqual([
    `direct:0x${"2".repeat(64)}`,
    `link:0x${"3".repeat(64)}`,
    `received:0x${"1".repeat(64)}`,
    `rfq:0x${"4".repeat(64)}`,
  ]);
});

it("sends one early copy of RFQ notes an earlier build saved without one", async () => {
  // The earlier build's last copy was made before the trade.
  recordBackup(session, Date.now(), "relayer");
  session.vault.sealWallet = emptyPositionWalletState(
    1n,
    "0x" + "a1".repeat(20),
  );
  session.vault.sealWallet.notes.push({
    position: "0x" + "10".repeat(32),
    shares: "3",
    cm: "0x" + "11".repeat(32),
    blind: [1, 2, 3, 4, 5, 6, 7],
    source: "rfq",
  });
  await saveVault(session);
  // The next scheduled copy is far off, so only an early one goes out.
  localStorage.setItem(
    `seal:backup-due:${session.address.toLowerCase()}`,
    String(Date.now() + 10 ** 9),
  );
  const timing = { relayer: () => 10 ** 9, soon: () => 5, tick: 10, store };
  stop = startAutoBackup(config, session, timing);
  await vi.waitFor(() =>
    expect(backupState(session, "relayer").kind).toBe("current"),
  );
  expect(uploadBackup).toHaveBeenCalledTimes(1);

  // Opened again after another change: the copy has the note, so the schedule holds.
  stop();
  session.vault.sealWallet.legs.push({
    tradeHash: "0x" + "22".repeat(32),
    deadline: 1,
    nullifiers: [],
    receives: "0x" + "33".repeat(32),
  });
  await saveVault(session);
  expect(backupState(session, "relayer").kind).toBe("outdated");
  stop = startAutoBackup(config, session, timing);
  await pause(60);
  expect(uploadBackup).toHaveBeenCalledTimes(1);
});

it("cancels an in-flight upload when turned off and still keeps the local copy", async () => {
  await enableAutoBackup(session);
  let pending: AbortSignal | undefined;
  vi.mocked(uploadBackup).mockImplementationOnce(
    (_keys, _text, _targets, options) =>
      new Promise((_, reject) => {
        pending = options?.signal;
        pending?.addEventListener("abort", () => reject(pending?.reason), {
          once: true,
        });
      }),
  );
  stop = startAutoBackup(config, session, { folder: 5, store });
  await vi.waitFor(() => expect(pending?.aborted).toBe(false));
  await forgetBackupSecret(session);
  expect(pending?.aborted).toBe(true);
  kickAutoBackup(session, "relayer", true);
  await vi.waitFor(() => expect(writeFolderBackup).toHaveBeenCalledTimes(1));
  expect(backupState(session, "relayer").kind).toBe("none");
  expect(uploadBackup).toHaveBeenCalledTimes(1);
  await enableAutoBackup(session);
  await vi.waitFor(() => expect(uploadBackup).toHaveBeenCalledTimes(2));
  await vi.waitFor(() =>
    expect(backupState(session, "relayer").kind).toBe("current"),
  );
});

it("retries quietly when the relayer can't be reached", async () => {
  vi.mocked(uploadBackup).mockRejectedValueOnce(
    new TypeError("Failed to fetch"),
  );
  // On by default: backup keys come from the recovery words.
  stop = startAutoBackup(config, session, {
    relayer: () => 10 ** 9,
    folder: 5,
    store,
  });
  await vi.waitFor(() => expect(uploadBackup).toHaveBeenCalledTimes(1));
  expect(backupState(session, "relayer").kind).toBe("none");
  // The folder copy still holds the account, so nothing asks for attention.
  await vi.waitFor(() => expect(backupCurrent(session)).toBe(true));
});

it("says at once when the account no longer fits the relayer backup, and in the bell (#368)", async () => {
  const pool = "0x00000000000000000000000000000000000000a1";
  const state = emptyPositionWalletState(11155111n, pool);
  // Six open orders, each with a proof as large as a real one: past the backup's fixed size.
  const proof = "0x" + "ab".repeat(79_300);
  state.intents = Array.from({ length: 6 }, (_, i) => ({
    id: "0x" + (i + 1).toString(16).padStart(64, "0"),
    adapter: "0x00000000000000000000000000000000000000b2",
    intent: {
      terms: {
        sellPosition: "0x" + "10".repeat(32),
        sellShares: 100n,
        buyPosition: "0x" + "41".repeat(32),
        startAmount: 120n,
        endAmount: 110n,
        auctionStart: 1_700_000_000n,
        auctionEnd: 1_700_000_600n,
        expiresAt: 9_000_000_000n,
        receivePrecommitment: "0x" + "42".repeat(32),
        nonce: "0x" + (i + 1).toString(16).padStart(64, "0"),
      },
      proof,
      pv: Array.from({ length: 76 }, (_, j) => BigInt(j)),
      memoHash: "0x" + "44".repeat(32),
      hint: "0x" + "45".repeat(32),
    },
    nullifiers: ["0x" + (0x100 + i).toString(16).padStart(64, "0")],
    receivePre: "0x" + "42".repeat(32),
    expiresAt: 9_000_000_000,
  }));
  session.vault.sealWallet = state;
  await saveVault(session);
  stop = startAutoBackup(config, session, {
    relayer: () => 10 ** 9,
    folder: 5,
    store,
  });
  // Sealing a half-megabyte account takes a while when the suite runs in parallel.
  await vi.waitFor(
    () =>
      expect(autoBackupStatus(session).relayer).toMatchObject({
        state: "retrying",
        tooLarge: true,
      }),
    { timeout: 30_000 },
  );
  expect(uploadBackup).not.toHaveBeenCalled();
  const need = backupNeed(session, autoBackupStatus(session));
  expect(need.space).toBe("full");
}, 60_000);

it("warns before the relayer backup fills", () => {
  const saved = (filled: number) => ({
    relayer: { state: "saved" as const, stored: 2, missed: 0, filled },
    folder: { state: "off" as const },
  });
  expect(backupNeed(session, saved(0.69)).space).toBeUndefined();
  expect(backupNeed(session, saved(0.7))).toMatchObject({
    space: "nearly",
    filled: 0.7,
  });
});

it("after a degraded restore, merges a recovered remote copy into the open account", async () => {
  session.vault.sealWallet = emptyPositionWalletState(
    BigInt(config.chainId),
    "0x" + "a1".repeat(20),
  );
  const address = paymentAddress({
    ...(await deriveRootKeys(createRootPhrase())),
  });
  session.vault.contacts = upsertContact(
    [],
    address,
    config.chainId,
    "Recovered contact",
    1,
  );
  const { text } = await exportAccountFile(session);
  session.vault.contacts = [];
  await saveVault(session);
  await markBackupRestorePending(session);
  vi.mocked(fetchAllBackups).mockResolvedValue({
    copies: [
      {
        text,
        version: 1,
        storedAt: 1,
        relayer: "https://other.example",
        notes: [],
      },
    ],
    unavailable: [],
  });
  stop = startAutoBackup(config, session, { store });
  await vi.waitFor(
    () =>
      expect(
        session.vault.contacts?.some((c) => c.name === "Recovered contact"),
      ).toBe(true),
    { timeout: 10_000 },
  );
});
