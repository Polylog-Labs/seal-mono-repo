import { afterEach, describe, expect, it, vi } from "vitest";
import { JsonRpcProvider } from "ethers";
import {
  PoolView,
  PositionWallet,
  emptyPositionWalletState,
  type StarkHelpers,
} from "@seal-pool/sdk/stark";
import { loadHelpers } from "./stark-prover";
import {
  APP_FIELDS,
  decryptVault,
  encryptVault,
  mergeAccountVault,
  newVault,
  saveVault,
  VaultSizeError,
  vaultWords,
} from "./storage";
import { vaultKeysFromPhrase } from "./account-root";
import { importVaultKey, sealAccountFile, STACK } from "./account-file";
import { MAX_BACKUP_FILE } from "./account-backup-crypto";
import { encodeAccountDocument } from "./account-document";
import { base64ToBytes, parse } from "./account-codec";
import {
  CHAIN_ID,
  POOL,
  sampleState,
  h32,
  inFlightRecord,
} from "../test-support/pool-state";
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
    // Ended now: a record that ended a month ago isn't saved (account-compaction.ts).
    vault.sealWallet.inFlight[1].updatedAt = Date.now();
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

  it("makes room for a withdrawal on the first sync of a nearly full vault", async () => {
    const { vault, key } = await vaultOf();
    const state = emptyPositionWalletState(CHAIN_ID, POOL);
    const proofBytes = 79_300;
    const [order] = sampleState({ proofBytes }).intents;
    state.intents = Array.from({ length: 37 }, (_, i) => ({
      ...order,
      id: h32(i),
    }));
    const encrypted = await encryptVault({ ...vault, sealWallet: state }, key);
    const opened = await decryptVault(encrypted, key);
    const withdrawal = {
      ...inFlightRecord(0x60, "proved", proofBytes),
      operation: "withdraw" as const,
    };
    withdrawal.request!.operation = "withdraw";
    const withWithdrawal = () =>
      encryptVault(
        {
          ...opened,
          sealWallet: { ...opened.sealWallet!, inFlight: [withdrawal] },
        },
        key,
      );
    await expect(withWithdrawal()).rejects.toThrow(VaultSizeError);

    const rpc = new JsonRpcProvider("http://127.0.0.1:1");
    rpc.destroy();
    const wallet = new PositionWallet({
      chainId: CHAIN_ID,
      pool: POOL,
      deploymentBlock: 0,
      positions: [],
      rpc,
      words: phrase,
      helpers: (await loadHelpers()) as unknown as StarkHelpers,
      prove: (() => {
        throw new Error("unused");
      }) as never,
      state: opened.sealWallet,
      save: async (next) => {
        opened.sealWallet = next;
      },
    });
    const view = new PoolView(
      { number: 1, hash: h32(1), timestamp: order.expiresAt + 1 },
      [],
    );
    vi.spyOn(wallet.history, "sync").mockResolvedValue(view);
    await wallet.sync();
    const restored = (await decryptVault(await withWithdrawal(), key))
      .sealWallet!;
    expect(restored.intents).toHaveLength(37);
    expect(restored.intents.every((i) => i.intent.proof === "0x")).toBe(true);
    expect(restored.inFlight[0].request).toEqual(withdrawal.request);
    const backup = await sealAccountFile(
      key,
      encodeAccountDocument({
        stack: STACK,
        exportedAt: Date.now(),
        pools: [{ chainId: String(CHAIN_ID), pool: POOL, state: restored }],
      }),
    );
    expect(backup.length).toBeLessThanOrEqual(MAX_BACKUP_FILE);
  }, 30_000);

  it("saves a list past 10,000 records: only the account's size is a limit", async () => {
    const { vault, key } = await vaultOf();
    vault.sealWallet = emptyPositionWalletState(CHAIN_ID, POOL);
    vault.sealWallet.announced = Array.from({ length: 10_001 }, (_, i) => ({
      cm: "0x" + i.toString(16).padStart(64, "0"),
      position: h32(0x10),
      shares: "1",
      precommitment: h32(0x11),
      memoHash: h32(0x12),
    }));
    const opened = await decryptVault(await encryptVault(vault, key), key);
    expect(opened.sealWallet!.announced).toHaveLength(10_001);
  }, 30_000);

  it("reads a record kept for a newer version once this version knows it", async () => {
    const { vault, key } = await vaultOf();
    vault.newerRecords = { recoverySavedAt: 5, later: "kept" };
    const opened = await decryptVault(await encryptVault(vault, key), key);
    expect(opened.recoverySavedAt).toBe(5);
    expect(opened.newerRecords).toEqual({ later: "kept" });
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
