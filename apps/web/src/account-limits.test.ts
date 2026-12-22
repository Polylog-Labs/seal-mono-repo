/**
 * Regression tests for #368, #377 and #383(a) on a real session: the room a nearly full account
 * keeps, also for a wallet that was just refused something, an export this device can't save, a
 * restore given a damaged copy, one of another deployment or a merge too large to save, and the
 * multi-network registry under concurrent changes.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { JsonRpcProvider } from "ethers";
import {
  PoolView,
  PositionWallet,
  emptyPositionWalletState,
  type IntentRequest,
  type PoolEvent,
  type PreparedIntent,
  type TransactResult,
  type TransactWitness,
} from "@seal-pool/sdk/stark";
import {
  loadNodeProver,
  treeRoot,
} from "../../../seal-pool/packages/sdk/src/stark/testProver";
import {
  exportAccountFile,
  finishNewAccount,
  prepareNewAccount,
  readAccountFile,
  restorePrivateAccount,
  type NewAccount,
} from "./private-account";
import { KDF_LIMITS, importVaultKey, sealAccountFile } from "./account-file";
import { initializeAccountStorage } from "./account-storage";
import {
  ACCOUNT_HEADROOM_BYTES,
  AccountNearlyFullError,
  VaultSizeError,
  accountLockReleased,
  decryptVault,
  saveVault,
  savedVaultBytes,
} from "./storage";
import { readAccountStorage } from "./account-storage";
import { sealWalletStorage } from "./wallet-storage";
import { resumeOrders } from "./order-resume";
import {
  dropRegistryEntries,
  registryEntries,
  retainRegistryEntries,
} from "./multichain-account";
import { encodeAccountDocument, poolKey } from "./account-document";
import { decode, encode, MAX_ACCOUNT_BYTES } from "./account-codec";
import { h32, inFlightRecord, sampleState } from "../test-support/pool-state";
import type { Config, Session } from "./types";

const hooks = vi.hoisted(() => ({
  /** Runs before each write to account storage, with the record's name. */
  write: undefined as undefined | ((context: string) => Promise<void>),
}));
vi.mock("./account-storage", async (original) => {
  const actual = await original<typeof import("./account-storage")>();
  return {
    ...actual,
    writeAccountStorage: async (
      ...args: Parameters<typeof actual.writeAccountStorage>
    ) => {
      await hooks.write?.(args[0]);
      return actual.writeAccountStorage(...args);
    },
  };
});

const POOL = "0x00000000000000000000000000000000000000a1";
const SEAL = { chainId: 11155111, pool: POOL };
const config = {
  version: 1,
  chainId: 11155111,
  pool: "0x0000000000000000000000000000000000000031",
  deploymentId: "account-limits-test",
  sealPool: SEAL,
} as unknown as Config;
const cost = { memoryKiB: KDF_LIMITS.minMemoryKiB, passes: 1 };
const password = "maple orbit kettle violin harbor canyon";
const hx = (n: number) => "0x" + n.toString(16).padStart(64, "0");
const received = (byte: number) => ({
  position: h32(0x10),
  shares: String(byte),
  cm: h32(byte),
  blind: [1, 2, 3, 4, 5, 6, 7],
  source: "received" as const,
});
/** `count` open orders, each with a proof as large as a real one. */
const orders = (from: number, count: number) => {
  const [order] = sampleState({ proofBytes: 79_300 }).intents;
  return Array.from({ length: count }, (_, i) => ({
    ...order,
    id: hx(from + i),
    nullifiers: [hx(from + 0x10_000 + i)],
  }));
};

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
  hooks.write = undefined;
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
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw new Error("No network access allowed");
    }),
  );
  await freshDevice();
});
afterEach(async () => {
  hooks.write = undefined;
  for (const session of sessions.splice(0)) {
    session.releaseLock?.();
    await accountLockReleased(session.storageKey);
  }
  vi.unstubAllGlobals();
});

async function create() {
  const account: NewAccount = await prepareNewAccount(config, password, {
    cost,
  });
  const phrase = account.phrase;
  const key = await importVaultKey(account.rawKey.slice());
  const session = track(await finishNewAccount(account));
  return { phrase, key, session };
}

it("near the size limit, waits with new payments and still saves a cancellation and a withdrawal (#368)", async () => {
  const { session } = await create();
  session.vault.sealWallet!.intents = orders(0xa000, 33);
  await saveVault(session);
  expect(savedVaultBytes(session)).toBeGreaterThan(
    MAX_ACCOUNT_BYTES - ACCOUNT_HEADROOM_BYTES,
  );
  const wallet = await sealWalletStorage(session, SEAL);
  const adding = (record: ReturnType<typeof inFlightRecord>) => {
    const next = structuredClone(session.vault.sealWallet!);
    next.inFlight.push(record);
    return next;
  };
  const kept = session.vault.sealWallet;
  await expect(
    wallet.save(adding(inFlightRecord(0x60, "proved", 79_300))),
  ).rejects.toBeInstanceOf(AccountNearlyFullError);
  expect(session.vault.sealWallet).toBe(kept);
  const cancel = {
    ...inFlightRecord(0x70, "proved", 79_300),
    operation: "split" as const,
    nullifiers: [hx(0xa000 + 0x10_000), h32(0x71)],
  };
  await wallet.save(adding(cancel));
  const withdrawal = {
    ...inFlightRecord(0x80, "proved", 79_300),
    operation: "withdraw" as const,
  };
  await wallet.save(adding(withdrawal));
  const saved = await decryptVault(
    (await readAccountStorage(session.storageKey))!,
    session.encryptionKey,
  );
  expect(saved.sealWallet!.inFlight.map((r) => r.id)).toEqual([
    cancel.id,
    withdrawal.id,
  ]);
}, 60_000);

const h = await loadNodeProver();
const USDC = {
  id: hx(0x11),
  token: "0x" + "11".repeat(20),
  mode: "idle",
  symbol: "USDC",
  decimals: 6,
} as const;

/**
 * One open wallet of a nearly full account, as the app keeps it: 100 shares behind an open order
 * and 100 free, with a signer whose transactions land.
 */
async function nearlyFull() {
  const { session } = await create();
  const storage = await sealWalletStorage(session, SEAL);
  const deposits = [0, 1].map(() =>
    h.depositNote(storage.words, BigInt(SEAL.chainId), POOL),
  );
  const cms = deposits.map((d) => h.noteCommitment(USDC.id, "100", d.pre!));
  const root = treeRoot(h, cms);
  const logs: PoolEvent[] = [
    {
      event: "PositionRegistered",
      positionId: USDC.id,
      token: USDC.token,
      mode: 0,
      index: 0,
      block: 1,
      tx: hx(1),
    },
    ...deposits.map(
      (deposit, leaf): PoolEvent => ({
        event: "Deposit",
        positionId: USDC.id,
        cm: cms[leaf],
        leaf,
        amount: "100",
        shares: "100",
        hint: deposit.depositHint!,
        index: 1 + leaf,
        block: 1,
        tx: hx(2 + leaf),
      }),
    ),
    {
      event: "RootCommitted",
      root,
      leaves: 2,
      index: 3,
      block: 1,
      tx: hx(4),
    },
  ];
  const open = async () => {
    const rpc = new JsonRpcProvider("http://127.0.0.1:1");
    rpc.destroy();
    const sdk = new PositionWallet({
      chainId: BigInt(SEAL.chainId),
      pool: POOL,
      deploymentBlock: 0,
      positions: [USDC],
      rpc,
      helpers: h,
      prove: (() => {
        throw new Error("unused");
      }) as never,
      adapters: { intent: "0x" + "77".repeat(20) },
      pollMilliseconds: 1,
      ...(await sealWalletStorage(session, SEAL)),
    });
    vi.spyOn(sdk.history, "sync").mockImplementation(
      async () =>
        new PoolView({ number: 10, hash: hx(10), timestamp: 1_000 }, [...logs]),
    );
    return sdk;
  };
  const before = await open();
  const [held] = before.notes(await before.sync());
  const list = orders(0xa000, 33);
  list[0].nullifiers = [held.nf];
  list[0].expiresAt = 9_000_000_000;
  session.vault.sealWallet!.intents = list;
  await saveVault(session);
  expect(savedVaultBytes(session)).toBeGreaterThan(
    MAX_ACCOUNT_BYTES - ACCOUNT_HEADROOM_BYTES,
  );
  const sdk = await open();
  let proof: TransactResult;
  let made = 0;
  Object.assign(sdk, {
    proveTransact: async (witness: TransactWitness) => {
      const { nf } = sdk
        .notes(await sdk.sync())
        .find((n) => n.index === witness.inIndex[0])!;
      const fresh = () => hx(0x700 + made++);
      proof = {
        method: "transact",
        root,
        nf: [nf, fresh()],
        cm: [fresh(), fresh(), fresh()],
        expiry: witness.expiry,
        calldata: "0x",
        hint: hx(0),
      } as unknown as TransactResult;
      return { result: proof, ms: 1 };
    },
  });
  let sent = 0;
  const signer = {
    estimateGas: async () => 100_000n,
    sendTransaction: vi.fn(async () => {
      const n = sent++;
      const hash = hx(0x600 + n);
      return {
        hash,
        wait: async () => {
          logs.push({
            event: "Transact",
            nf: proof.nf,
            cm: proof.cm,
            firstIndex: 2 + 3 * n,
            memoHash: hx(0),
            hint: hx(0),
            index: 4 + n,
            block: 2 + n,
            tx: hash,
          });
          return { hash, status: 1 };
        },
      };
    }),
  };
  return { session, sdk, signer, order: list[0].id };
}
/** What must still work once the wallet was refused something. */
async function cancelsAndWithdraws({
  session,
  sdk,
  signer,
  order,
}: Awaited<ReturnType<typeof nearlyFull>>) {
  await sdk.cancelIntent(signer as never, order);
  await sdk.withdraw(signer as never, USDC.id, 40n, "0x" + "99".repeat(20), 1n);
  expect(signer.sendTransaction).toHaveBeenCalledTimes(2);
  const saved = await decryptVault(
    (await readAccountStorage(session.storageKey))!,
    session.encryptionKey,
  );
  expect(
    saved.sealWallet!.inFlight.map((r) => [r.operation, r.state]),
  ).toContainEqual(["withdraw", "mined"]);
  expect(
    sdk.intentsAt(await sdk.sync()).find((i) => i.id === order)!.status,
  ).toBe("cancelled");
  return saved.sealWallet!;
}

it("a wallet refused a quote's precommitment still cancels and withdraws (#368)", async () => {
  const near = await nearlyFull();
  await expect(near.sdk.rfqReceive(USDC.id, 50n)).rejects.toBeInstanceOf(
    AccountNearlyFullError,
  );
  // Before: the refused precommitment stayed in the wallet, and every later save was refused.
  expect(near.sdk.state.requests).toEqual([]);
  const saved = await cancelsAndWithdraws(near);
  expect(saved.requests).toEqual([]);
}, 60_000);

it("a wallet refused an order never publishes it, and still cancels and withdraws (#368)", async () => {
  const near = await nearlyFull();
  const { sdk } = near;
  const [record] = orders(0xf000, 1);
  const request = {} as IntentRequest;
  const intent = {
    ...record.intent,
    terms: { ...record.intent.terms, expiresAt: 9_000_000_000n },
  };
  const prepared: PreparedIntent = {
    request,
    id: record.id,
    adapter: record.adapter,
    terms: intent.terms,
    intent,
    nullifiers: record.nullifiers,
    notes: [],
    ms: 1,
  };
  await expect(sdk.placeIntent(request, { prepared })).rejects.toBeInstanceOf(
    AccountNearlyFullError,
  );
  const publish = vi.fn(async () => ({}));
  const { sent } = await resumeOrders({
    rows: sdk.intentsAt(await sdk.sync()),
    publish,
    published: async () => {},
  });
  // The saved orders are sent again. Before: the refused one with them.
  expect(sent).toHaveLength(33);
  expect(sent).not.toContain(record.id);
  expect(publish).not.toHaveBeenCalledWith(intent);
  const saved = await cancelsAndWithdraws(near);
  expect(saved.intents).toHaveLength(33);
  expect(saved.intents.map((i) => i.id)).not.toContain(record.id);
}, 60_000);

it("exports the account file when this device can't save it (#368)", async () => {
  const { session, key } = await create();
  session.vault.sealWallet!.notes.push(received(0xd1));
  hooks.write = async (context) => {
    if (context === session.storageKey)
      throw new DOMException(
        "The quota has been exceeded.",
        "QuotaExceededError",
      );
  };
  await expect(saveVault(session)).rejects.toThrow(/quota/);
  const { text } = await exportAccountFile(session);
  hooks.write = undefined;
  const { document } = await readAccountFile(text, key);
  expect(document.pools[0].state.notes).toContainEqual(received(0xd1));
});

it("restores the other copies when one holds another deployment's records, and says so (#377)", async () => {
  const { session, phrase, key } = await create();
  const creationBlock = {
    chainId: config.chainId,
    deploymentId: config.deploymentId,
    number: 5,
    hash: h32(0x05),
  };
  session.vault.creationBlock = creationBlock;
  session.vault.sealWallet!.notes = [received(0xd5)];
  await saveVault(session);
  const good = await exportAccountFile(session);
  // The same pool's records, saved under another deployment's creation block.
  const { document } = await readAccountFile(good.text, key);
  const [entry] = document.pools;
  const app = decode(entry.app!) as Record<string, unknown>;
  const foreign = await sealAccountFile(
    key,
    encodeAccountDocument({
      ...document,
      pools: [
        {
          ...entry,
          state: { ...entry.state, notes: [received(0xd6)] },
          app: encode({
            ...app,
            creationBlock: { ...creationBlock, deploymentId: "elsewhere" },
          }),
        },
      ],
    }),
  );
  await freshDevice();
  const restored = await restorePrivateAccount(config, phrase, password, {
    files: [foreign, good.text],
    cost,
  });
  track(restored.session);
  expect(restored.skipped).toBe(1);
  expect(restored.skippedCopies.get(0)).toMatch(/another deployment/);
  expect(restored.session.vault.sealWallet!.notes).toEqual([received(0xd5)]);
  expect(restored.session.vault.creationBlock).toEqual(creationBlock);
  // Into the open account, which knows its creation block. Before: "Cannot merge creation blocks
  // from different deployments", and nothing restored.
  const again = await restorePrivateAccount(config, phrase, password, {
    current: restored.session,
    files: [foreign, good.text],
    cost,
  });
  expect(again.skippedCopies.get(0)).toMatch(/another deployment/);
  expect(again.session.vault.sealWallet!.notes).toEqual([received(0xd5)]);
  // The file the person chose has to merge: it is refused with the reason.
  await freshDevice();
  await expect(
    restorePrivateAccount(config, phrase, password, {
      chosenFile: foreign,
      cost,
    }),
  ).rejects.toThrow(/another deployment/);
});

it("restores the other copies when one holds a record its reader refuses, and exports no such file (#377)", async () => {
  const { session, phrase, key } = await create();
  session.vault.sealWallet!.notes = [received(0xd5)];
  await saveVault(session);
  const good = await exportAccountFile(session);
  const contacts = [
    { id: "0xbad", chainId: 1, address: "nope", name: "x", createdAt: 1 },
  ];
  const { document } = await readAccountFile(good.text, key);
  const bad = await sealAccountFile(
    key,
    encodeAccountDocument({
      ...document,
      pools: document.pools.map((entry) => ({
        ...entry,
        app: encode({ contacts }),
      })),
    }),
  );
  session.vault.contacts = contacts as never;
  await expect(exportAccountFile(session)).rejects.toThrow(/contact/i);
  await freshDevice();
  const restored = await restorePrivateAccount(config, phrase, password, {
    files: [bad, good.text],
    cost,
  });
  track(restored.session);
  expect(restored.skipped).toBe(1);
  expect(restored.skippedCopies.get(0)).toMatch(/damaged/);
  expect(restored.session.vault.sealWallet!.notes).toEqual([received(0xd5)]);
  // The file the person chose has to be readable.
  await freshDevice();
  await expect(
    restorePrivateAccount(config, phrase, password, { chosenFile: bad, cost }),
  ).rejects.toThrow("This account file is damaged.");
});

it("refuses a merge too large to save before it replaces anything of the open account (#377)", async () => {
  const { session, phrase } = await create();
  session.vault.sealWallet!.intents = orders(0xa000, 20);
  await saveVault(session);
  const { text } = await exportAccountFile(session);
  session.vault.sealWallet!.intents = orders(0xc000, 20);
  await saveVault(session);
  const open = session.vault;
  const epoch = session.accountEpoch;
  await expect(
    restorePrivateAccount(config, phrase, password, {
      current: session,
      files: [text],
      cost,
    }),
  ).rejects.toBeInstanceOf(VaultSizeError);
  expect(session.vault).toBe(open);
  expect(session.accountEpoch).toBe(epoch);
}, 60_000);

it("keeps a registry entry a restore adds while another change of the registry is writing (#383)", async () => {
  const address = "0x" + "ab".repeat(20);
  const key = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(32).fill(7),
    "AES-GCM",
    false,
    ["encrypt", "decrypt"],
  );
  const entry = (chain: number, pool: string, note: number) => {
    const state = emptyPositionWalletState(BigInt(chain), pool);
    state.notes = [received(note)];
    return { chainId: String(chain), pool, state };
  };
  const sepolia = entry(11155111, "0x" + "a1".repeat(20), 0x11);
  const mainnet = entry(1, "0x" + "b2".repeat(20), 0x22);
  await retainRegistryEntries(address, key, [sepolia, mainnet]);
  // A tab drops the entry its vault took in; its write waits a moment.
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let first = true;
  hooks.write = async () => {
    if (!first) return;
    first = false;
    await released;
  };
  const drop = dropRegistryEntries(address, key, [
    poolKey(sepolia.chainId, sepolia.pool),
  ]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  // Meanwhile a restore keeps a newer copy of the other network, with a note just received.
  const newer = entry(1, "0x" + "b2".repeat(20), 0x33);
  const retain = retainRegistryEntries(address, key, [newer]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  release();
  await Promise.all([drop, retain]);
  const after = await registryEntries(address, key);
  expect(after.map((p) => p.chainId)).toEqual(["1"]);
  expect(after[0].state.notes.map((n) => n.cm).sort()).toEqual([
    h32(0x22),
    h32(0x33),
  ]);
});
