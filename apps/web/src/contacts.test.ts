import { readAccountStorage } from "./account-storage";
import { expect, it, vi, afterEach } from "vitest";
import { paymentAddress } from "./files";
import { id as keccakId } from "ethers";
import { STACK, mergeDocuments } from "./account-document";
import { encode } from "./account-codec";
import { emptyPositionWalletState } from "@seal-pool/sdk/stark";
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
  mergeAppRecords,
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

/** A valid contact without deriving an address: an earlier version's address, kept as saved. */
const saved = (n: number, updatedAt = 1, removed = false) => {
  const address = "0x" + n.toString(16).padStart(2496, "0");
  return {
    id: keccakId(`11155111:${address}`),
    chainId: 11155111,
    address,
    name: "c" + n,
    createdAt: 1,
    updatedAt,
    ...(removed ? { deletedAt: updatedAt } : {}),
  };
};
const book = (from: number, count: number, updatedAt = 1, removed = false) =>
  Array.from({ length: count }, (_, i) =>
    saved(from + i, updatedAt + i, removed),
  );

it("merges two address books past 1,000 contacts instead of refusing the restore (#377)", () => {
  const copy = (contacts: unknown[]) => ({
    stack: STACK as typeof STACK,
    exportedAt: 1,
    pools: [
      {
        chainId: "11155111",
        pool: "0x00000000000000000000000000000000000000a1",
        state: emptyPositionWalletState(
          11155111n,
          "0x00000000000000000000000000000000000000a1",
        ),
        app: encode({ contacts }),
      },
    ],
  });
  const a = book(1, 600, 1);
  const b = book(10_000, 600, 1_000);
  // Before: "The merged address book exceeds 1,000 contacts."
  const document = mergeDocuments(copy(a), copy(b), mergeAppRecords);
  expect(document.pools).toHaveLength(1);
  const merged = mergeContacts(a, b);
  expect(merged).toHaveLength(1000);
  expect(mergeContacts(b, a)).toEqual(merged);
  expect(validateContacts(merged)).toEqual(merged);
  // The ones changed longest ago go.
  expect(merged.map((c) => c.name)).not.toContain("c1");
  expect(merged.map((c) => c.name)).toContain("c600");
});

it("drops the oldest removals before any kept contact", () => {
  const kept = book(1, 600, 1);
  const removals = book(20_000, 600, 5_000, true);
  const merged = mergeContacts(kept, removals);
  expect(merged).toHaveLength(1000);
  expect(merged.filter((c) => c.deletedAt === undefined)).toHaveLength(600);
  const left = merged.filter((c) => c.deletedAt !== undefined);
  expect(Math.min(...left.map((c) => c.updatedAt))).toBe(5_200);
});

it("adds a contact past 1,000 records only in a removal's place", async () => {
  const address = await recipient();
  const full = book(1, 1000, 1);
  expect(() =>
    upsertContact(full, address, 11155111, "One more", 9_000),
  ).toThrow("The address book holds 1,000 contacts.");
  const room = removeContact(full, full[0].id, 9_000);
  const added = upsertContact(room, address, 11155111, "One more", 9_001);
  expect(added).toHaveLength(1000);
  expect(added.filter((c) => c.deletedAt === undefined)).toHaveLength(1000);
});
