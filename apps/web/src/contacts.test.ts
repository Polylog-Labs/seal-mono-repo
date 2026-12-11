import { readAccountStorage } from "./account-storage";
import { expect, it, vi, afterEach } from "vitest";
import { paymentAddress } from "./files";
import {
  mergeContacts,
  recentRecipients,
  removeContact,
  upsertContact,
  validateContacts,
} from "./contacts";
import {
  decryptVault,
  encryptVault,
  mergeAccountVault,
  saveVault,
} from "./storage";
import type { AccountVault, Activity, Session } from "./types";
import { createRootPhrase, deriveRootKeys, vaultKeysFromPhrase } from "./account-root";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const recipient = async () =>
  paymentAddress(await deriveRootKeys(createRootPhrase()));
// Stored send history is validated against the account's own network.
const storageKey = `seal:account:v1:31337:local:0x${"11".repeat(20)}`;
it("lists unique address-bound sends in newest-first order", async () => {
  const first = await recipient();
  const second = await recipient();
  const item = (
    timestamp: number,
    address?: string,
    kind: Activity["kind"] = "send",
  ): Activity => ({
    id: String(timestamp),
    kind,
    timestamp,
    recipient: address,
    token: "USDC",
    amount: "100",
    txHash: "",
  });
  expect(
    recentRecipients(
      [
        item(1, first),
        item(5),
        item(6, await recipient(), "receive"),
        item(3, second),
        item(4, first),
      ],
      31337,
    ),
  ).toEqual([first, second]);
});
it("canonicalizes contacts, updates names without duplicates and preserves deletion across restore", async () => {
  const address = await recipient();
  const first = upsertContact([], ` ${address} `, 31337, "Alice", 1);
  const renamed = upsertContact(first, address, 31337, "Alice work", 2);
  expect(renamed).toHaveLength(1);
  expect(mergeContacts(renamed, first)).toEqual(renamed);
  const removed = removeContact(renamed, renamed[0].id, 3);
  expect(mergeContacts(first, removed)).toEqual(removed);
  expect(mergeContacts(removed, first)).toEqual(removed);
  expect(
    upsertContact(removed, address, 31337, "Alice restored", 4)[0].deletedAt,
  ).toBeUndefined();
  const concurrent = upsertContact(first, address, 31337, "Other name", 2);
  expect(mergeContacts(concurrent, renamed)).toEqual(
    mergeContacts(renamed, concurrent),
  );
  const independentlyCreated = [{ ...renamed[0], createdAt: 2 }];
  expect(mergeContacts(independentlyCreated, renamed)).toEqual(
    mergeContacts(renamed, independentlyCreated),
  );
});
it("rejects malformed names, revisions and duplicate IDs; one address serves every network", async () => {
  const address = await recipient();
  expect(upsertContact([], address, 1, "Alice")).toHaveLength(1);
  for (const name of ["", " ", "x".repeat(81), "hidden\nname"])
    expect(() => upsertContact([], address, 31337, name)).toThrow();
  const contacts = upsertContact([], address, 31337, "Alice", 10);
  for (const invalid of [
    [contacts[0], contacts[0]],
    [{ ...contacts[0], updatedAt: 0 }],
    [{ ...contacts[0], id: "forged" }],
    Array(1001).fill(contacts[0]),
  ])
    expect(() => validateContacts(invalid)).toThrow();
});
it("encrypts one complete account document for local storage and a second device round trip", async () => {
  const { keys } = await vaultKeysFromPhrase(createRootPhrase());
  const key = await crypto.subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
  // AccountKeys extend payment keys with recovery/indexing keys; use realistic sized fixture data.
  const vault = {
    version: 1,
    keyFormat: 1,
    keys,
    contacts: upsertContact(
      [],
      await recipient(),
      31337,
      "Private contact",
      10,
    ),
    notes: [
      { scope: 1n, asset: 2n, commitment: 3n, nullifier: 4n, value: 500n },
    ],
    activity: [
      {
        id: "tx:0",
        kind: "send",
        token: "USDC",
        amount: "100",
        recipient: await recipient(),
        txHash: "0x123",
        timestamp: 10,
      },
    ],
    paymentPayloads: { hash: "ciphertext" },
    transactions: [],
    recovery: { records: [], outbox: [] },
    relayJobs: [],
    balanceCache: { block: 10 },
  } as unknown as AccountVault;
  const encrypted = await encryptVault(vault, key);
  expect(encrypted).not.toContain("Private contact");
  expect(encrypted).not.toContain(vault.contacts![0].address);
  expect((await decryptVault(encrypted, key)).contacts).toEqual(vault.contacts);
  const local = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    setItem: (k: string, v: string) => local.set(k, v),
  });
  await saveVault({
    vault,
    encryptionKey: key,
    storageKey,
    locked: false,
  } as Session);
  const disk = await decryptVault((await readAccountStorage(storageKey))!, key);
  // A second device reads the same committed ciphertext.
  const drive = await decryptVault(
    (await readAccountStorage(storageKey))!,
    key,
  );
  expect(drive).toEqual(disk);
  const merged = mergeAccountVault(disk, drive);
  expect(merged.contacts).toEqual(vault.contacts);
  expect(merged.activity).toEqual(vault.activity);
  expect(merged.balanceCache).toBeUndefined(); // Restored cached balances cannot authorize a spend.
});
