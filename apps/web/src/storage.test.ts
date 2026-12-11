import { afterEach, describe, expect, it, vi } from "vitest";
import {
  APP_FIELDS,
  decryptVault,
  encryptVault,
  mergeAccountVault,
  newVault,
  saveVault,
  vaultWords,
} from "./storage";
import { vaultKeysFromPhrase } from "./account-root";
import { importVaultKey } from "./account-file";
import { base64ToBytes, parse } from "./account-codec";
import { sampleState, h32 } from "../test-support/pool-state";
import type { AccountVault, Session } from "./types";

const phrase = `${"abandon ".repeat(23)}art`;
const other = `${"zoo ".repeat(23)}vote`;

async function vaultOf(words = phrase) {
  const { root, keys } = await vaultKeysFromPhrase(words);
  const vault = newVault(keys, {
    access: { kind: "private", id: keys.accountId!, name: "Savings" },
    createdAt: 1,
  });
  return { vault, key: await importVaultKey(new Uint8Array(root.vaultKey)) };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("the device vault", () => {
  it("saves the root, the pool state and the app records, and derives every key again", async () => {
    const { vault, key } = await vaultOf();
    vault.sealWallet = sampleState();
    vault.contacts = [];
    // Transient wallet state is never saved.
    (vault as unknown as Record<string, unknown>).positionWallet = {
      notes: [1],
    };
    vault.notes = [{ commitment: 1n } as never];
    const encrypted = await encryptVault(vault, key);
    const envelope = JSON.parse(encrypted);
    expect(Object.keys(envelope)).toEqual([
      "format",
      "stack",
      "iv",
      "ciphertext",
    ]);
    expect(envelope).toMatchObject({
      format: "seal-account-vault",
      stack: "hash-based",
    });
    const plain = parse(
      new TextDecoder().decode(
        await crypto.subtle.decrypt(
          {
            name: "AES-GCM",
            iv: base64ToBytes(envelope.iv),
            additionalData: new TextEncoder().encode(
              "seal-account-vault|hash-based",
            ),
          },
          key,
          base64ToBytes(envelope.ciphertext),
        ),
      ),
    ) as Record<string, unknown>;
    expect(Object.keys(plain).sort()).toEqual(
      [
        "access",
        "activity",
        "contacts",
        "createdAt",
        "pool",
        "root",
        "stack",
      ].sort(),
    );
    const opened = await decryptVault(encrypted, key);
    expect(opened.keys.accountId).toBe(vault.keys.accountId);
    expect(vaultWords(opened)).toBe(phrase);
    expect(opened.sealWallet?.notes).toEqual(vault.sealWallet.notes);
    expect(opened.sealWallet?.inFlight[1].request).toBeUndefined();
    expect(opened.notes).toEqual([]);
    expect(opened).not.toHaveProperty("positionWallet");
  });

  it("never holds the pool's history", () => {
    expect(APP_FIELDS as readonly string[]).not.toContain("poolHistory");
    for (const field of APP_FIELDS)
      expect(field).not.toMatch(/leaves|leaf|history|checkpoint|graph/i);
  });

  it("opens only unchanged and under its own key", async () => {
    const { vault, key } = await vaultOf();
    const encrypted = await encryptVault(vault, key);
    const envelope = JSON.parse(encrypted);
    const bytes = base64ToBytes(envelope.ciphertext);
    bytes[0] ^= 1;
    const changed = JSON.stringify({
      ...envelope,
      ciphertext: Buffer.from(bytes).toString("base64"),
    });
    await expect(decryptVault(changed, key)).rejects.toThrow();
    const { key: otherKey } = await vaultOf(other);
    await expect(decryptVault(encrypted, otherKey)).rejects.toThrow();
  });
});

describe("two copies of a vault", () => {
  it("merge their pool states and contacts, whichever is current", async () => {
    const { vault } = await vaultOf();
    const a: AccountVault = { ...vault, sealWallet: sampleState() };
    const b: AccountVault = {
      ...structuredClone(vault),
      sealWallet: sampleState(),
    };
    b.sealWallet!.notes.push({
      position: h32(0x10),
      shares: "9",
      cm: h32(0xb0),
      blind: [1, 2, 3, 4, 5, 6, 7],
      source: "received",
    });
    b.contacts = [];
    const ab = mergeAccountVault(a, b);
    const ba = mergeAccountVault(b, a);
    expect(ab.sealWallet).toEqual(ba.sealWallet);
    expect(ab.sealWallet!.notes).toHaveLength(4);
    expect(mergeAccountVault(ab, b).sealWallet).toEqual(ab.sealWallet);
  });

  it("of two accounts are never merged", async () => {
    const { vault } = await vaultOf();
    const { vault: theirs } = await vaultOf(other);
    expect(() => mergeAccountVault(vault, theirs)).toThrow(
      "different private identity",
    );
  });
});

it("a delayed save cannot overwrite another tab after its account lock is released", async () => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    setItem: (key: string, value: string) => values.set(key, value),
  });
  const { vault, key } = await vaultOf();
  let encryptStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    encryptStarted = resolve;
  });
  let finishEncryption!: (value: ArrayBuffer) => void;
  vi.spyOn(crypto.subtle, "encrypt").mockImplementation(async () => {
    encryptStarted();
    return new Promise<ArrayBuffer>((resolve) => {
      finishEncryption = resolve;
    });
  });
  const session = {
    storageKey: "account-race",
    vault,
    encryptionKey: key,
    locked: false,
  } as unknown as Session;
  const oldWrite = saveVault(session);
  await started;
  session.locked = true;
  values.set(session.storageKey, "new tab's more recent encrypted notes");
  const rejected = expect(oldWrite).rejects.toThrow("locked");
  finishEncryption(new ArrayBuffer(16));
  await rejected;
  expect(values.get(session.storageKey)).toBe(
    "new tab's more recent encrypted notes",
  );
  await expect(saveVault(session)).rejects.toThrow("locked");
});
