/**
 * Payments others make to the account can't stop it from saving. Anyone who knows its address can
 * pay it, and every payment found was kept in the saved account: about 13,500 payments of dust
 * (some 0.5 ETH of gas on Base) passed MAX_ACCOUNT_BYTES, after which no save fit, so no sync and
 * no withdrawal went through, and a restore from the words failed the same way. Past its headroom
 * a saved vault now leaves their records out, those collected or taken back first, then the least
 * valuable, with the app records that name only them (storage.ts `roomyVault`).
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { JsonRpcProvider } from "ethers";
import {
  PoolView,
  PositionWallet,
  memoHash,
  type MemoNote,
  type PoolEvent,
  type TransactResult,
  type TransactWitness,
} from "@seal-pool/sdk/stark";
import {
  loadNodeProver,
  treeRoot,
} from "../../../seal-pool/packages/sdk/src/stark/testProver";
import {
  finishNewAccount,
  prepareNewAccount,
  restorePrivateAccount,
  type NewAccount,
} from "./private-account";
import { KDF_LIMITS } from "./account-file";
import {
  initializeAccountStorage,
  readAccountStorage,
} from "./account-storage";
import {
  ACCOUNT_HEADROOM_BYTES,
  accountLockReleased,
  decryptVault,
  saveVault,
  savedVaultBytes,
} from "./storage";
import { sealWalletStorage } from "./wallet-storage";
import { MAX_ACCOUNT_BYTES } from "./account-codec";
import { h32, inFlightRecord, sampleState } from "../test-support/pool-state";
import type { Activity, Config, Session } from "./types";

const POOL = "0x00000000000000000000000000000000000000a1";
const SEAL = { chainId: 8453, pool: POOL };
const config = {
  version: 1,
  chainId: 8453,
  pool: "0x0000000000000000000000000000000000000031",
  deploymentId: "received-payments-room",
  sealPool: SEAL,
} as unknown as Config;
const cost = { memoryKiB: KDF_LIMITS.minMemoryKiB, passes: 1 };
const password = "maple orbit kettle violin harbor canyon";
const LINE = MAX_ACCOUNT_BYTES - ACCOUNT_HEADROOM_BYTES;
const hx = (n: number) => "0x" + n.toString(16).padStart(64, "0");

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
  const session = track(await finishNewAccount(account));
  return { phrase, session };
}

/** What `session` last saved, read back from this device. */
async function saved(session: Session) {
  return decryptVault(
    (await readAccountStorage(session.storageKey))!,
    session.encryptionKey,
  );
}

const h = await loadNodeProver();
const USDC = {
  id: hx(0x11),
  token: "0x" + "11".repeat(20),
  mode: "idle",
  symbol: "USDC",
  decimals: 6,
} as const;
const PAYER = "zoo ".repeat(23) + "vote";
const CHAIN = BigInt(SEAL.chainId);

/**
 * The pool with 100,000 USDC deposited to the account of `words`, and a payer who pays it
 * reclaimable payments with memos. A memo here is a short stand-in that `openMemos` reads from a
 * table, so tens of thousands are quick; the memo cryptography has its own tests.
 */
function pool(words: string) {
  const savings = "100000000000";
  const deposit = h.depositNote(words, CHAIN, POOL);
  const cm = h.noteCommitment(USDC.id, savings, deposit.pre!);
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
    {
      event: "Deposit",
      positionId: USDC.id,
      cm,
      leaf: 0,
      amount: savings,
      shares: savings,
      hint: deposit.depositHint!,
      index: 1,
      block: 1,
      tx: hx(2),
    },
    {
      event: "RootCommitted",
      root: treeRoot(h, [cm]),
      leaves: 1,
      index: 2,
      block: 1,
      tx: hx(3),
    },
  ];
  const memos = new Map<string, string>();
  const notes = new Map<string, MemoNote>();
  const pk = h.accountPk(words);
  const refundPk = h.accountPk(PAYER);
  let actions = 0;
  let leaves = 1;
  let block = 2;
  /** A transact spending `nf` with `cm` its first output, its memo `memo`. */
  const transact = (nf: string, cm: string, memo: string) => {
    const n = 0x100_0000 + actions++ * 8;
    logs.push({
      event: "Transact",
      nf: [nf, hx(n + 1)],
      cm: [cm, hx(n + 2), hx(n + 3)],
      firstIndex: leaves,
      memoHash: memoHash(memo),
      hint: hx(0),
      index: logs.length,
      block: ++block,
      tx: hx(n + 4),
    } as PoolEvent);
    leaves += 3;
  };
  /** `count` payments of `shares` each; their commitments. */
  const pay = (count: number, shares: string) => {
    const made: string[] = [];
    for (let i = 0; i < count; i++) {
      const rho = [1_000_000_000 + actions, 1, 2, 3, 4, 5, 6];
      const pre = h.pendPre(pk, refundPk, rho);
      const note = h.noteCommitment(USDC.id, shares, pre).toLowerCase();
      const memo = hx(0x5000_0000 + actions);
      memos.set(memoHash(memo).toLowerCase(), memo);
      notes.set(memo, {
        position: USDC.id,
        shares: BigInt(shares),
        precommitment: pre,
        pending: { refundPk, rho },
      });
      transact(hx(0x200_0000 + actions), note, memo);
      made.push(note);
    }
    return made;
  };
  /** Someone spends the note of nullifier `nf`: its payer takes it back. */
  const spend = (nf: string) => transact(nf, hx(0x300_0000 + actions), hx(0));
  const open = async (session: Session) => {
    const rpc = new JsonRpcProvider("http://127.0.0.1:1");
    rpc.destroy();
    const sdk = new PositionWallet({
      chainId: CHAIN,
      pool: POOL,
      deploymentBlock: 0,
      positions: [USDC],
      rpc,
      helpers: h,
      prove: (() => {
        throw new Error("unused");
      }) as never,
      pollMilliseconds: 1,
      memos: {
        get: async (hash: string) => memos.get(hash.toLowerCase()),
        put: async () => {},
      } as never,
      openMemos: async (_keys, _chain, _pool, read) =>
        read.map((memo) => notes.get(memo)),
      ...(await sealWalletStorage(session, SEAL)),
    });
    vi.spyOn(sdk.history, "sync").mockImplementation(
      async () =>
        new PoolView({ number: block, hash: hx(block), timestamp: 1_000 }, [
          ...logs,
        ]),
    );
    return sdk;
  };
  return { savings: BigInt(savings), pay, spend, open };
}

it("payments others make never stop the account from saving: syncs, a withdrawal and a restore from the words go on", async () => {
  const { session, phrase } = await create();
  const words = (await sealWalletStorage(session, SEAL)).words;
  const { savings, pay, open } = pool(words);
  const sdk = await open(session);
  await sdk.sync();

  // 0.000001 USDC each, more than a saved account holds, and one real payment among them.
  pay(6_000, "1");
  await sdk.sync();
  const [real] = pay(1, "1000000000");
  pay(6_000, "1");
  await sdk.sync();
  pay(6_000, "1");
  await sdk.sync();
  expect(savedVaultBytes(session)).toBeLessThanOrEqual(LINE);
  // The open account holds every payment; the saved one the real one and as much dust as fits.
  expect(sdk.state.notes).toHaveLength(18_001);
  const kept = (await saved(session)).sealWallet!.notes.map((n) => n.cm);
  expect(kept).toContain(real);
  expect(kept.length).toBeGreaterThan(6_000);
  expect(kept.length).toBeLessThan(18_001);

  // A withdrawal syncs, saves and goes on to its proof.
  const proveTransact = vi.fn(
    async (
      _: TransactWitness,
    ): Promise<{ result: TransactResult; ms: number }> => {
      throw new Error("proving the withdrawal");
    },
  );
  Object.assign(sdk, { proveTransact });
  await expect(
    sdk.withdraw(
      { sendTransaction: vi.fn(), estimateGas: async () => 100_000n } as never,
      USDC.id,
      savings,
      "0x" + "99".repeat(20),
      1n,
    ),
  ).rejects.toThrow("proving the withdrawal");
  expect(proveTransact).toHaveBeenCalledTimes(1);

  // Another device, from the 24 words: the memos bring every payment back, and it saves.
  await freshDevice();
  const restored = track(
    (await restorePrivateAccount(config, phrase, password, { cost })).session,
  );
  const other = await open(restored);
  await other.sync();
  expect(other.state.notes).toHaveLength(18_001);
  expect(savedVaultBytes(restored)).toBeLessThanOrEqual(LINE);
  expect((await saved(restored)).sealWallet!.notes.map((n) => n.cm)).toContain(
    real,
  );
}, 300_000);

it("the wallet's order: payments collected or taken back leave first, then the least valuable, never one an action holds", async () => {
  const { session } = await create();
  const words = (await sealWalletStorage(session, SEAL)).words;
  const { pay, spend, open } = pool(words);
  const sdk = await open(session);
  const [small] = pay(1, "5");
  const [large] = pay(1, "900");
  const [takenBack] = pay(1, "700");
  const [held] = pay(1, "3");
  const view = await sdk.sync();
  const nf = (cm: string) => sdk.notes(view).find((n) => n.cm === cm)!.nf;
  // Its payer took one back; an action in flight spends another.
  spend(nf(takenBack));
  await sdk.sync();
  sdk.state.inFlight.push({
    ...inFlightRecord(0x60, "proved"),
    nullifiers: [nf(held), hx(0x61)],
    notes: [held],
  });
  expect(sdk.leaveOutOrder()).toEqual([takenBack, small, large]);
});

/** `count` payments others made, `shares` of them each: the largest last. */
const payments = (count: number, source: "received" | "direct" = "received") =>
  Array.from({ length: count }, (_, i) => ({
    position: h32(0x10),
    shares: String(i + 1),
    cm: hx(0x10_0000 + i),
    blind: [1, 2, 3, 4, 5, 6, 7],
    source,
  }));
const decimal = (cm: string) => BigInt(cm).toString();

it("a vault past its headroom leaves out the least valuable payments with what names only them, and keeps the rest", async () => {
  const { session } = await create();
  const state = session.vault.sealWallet!;
  state.notes = payments(24_000);
  // Direct payments, spendable at once, of one share each: after every reclaimable one.
  const direct = payments(4, "direct").map((n, i) => ({
    ...n,
    cm: hx(0x20_0000 + i),
    shares: "1",
  }));
  state.notes.push(...direct);
  session.vault.announcedPayments = state.notes.map((n) => decimal(n.cm));
  const arrival = (cm: string): Activity => ({
    id: `arrival:${decimal(cm)}`,
    kind: "receive",
    token: "USDC",
    amount: "1 USDC",
    timestamp: 1,
    txHash: "",
    address: 0,
  });
  session.vault.activity = [...direct, ...state.notes.slice(0, 2)].map((n) =>
    arrival(n.cm),
  );
  session.vault.autoCollect = {
    [hx(0xaa01)]: { due: 0, manual: "small" },
    [hx(0xaa02)]: { due: 5, manual: "failed" },
    [hx(0xaa03)]: { due: 7 },
  };
  const before = structuredClone(state);
  await saveVault(session);
  expect(savedVaultBytes(session)).toBeLessThanOrEqual(LINE);
  expect(session.vault.sealWallet).toEqual(before);

  const copy = await saved(session);
  const kept = new Set(copy.sealWallet!.notes.map((n) => n.cm));
  const out = state.notes.filter((n) => !kept.has(n.cm));
  expect(out.length).toBeGreaterThan(0);
  // Reclaimable ones go before direct ones, each the fewest shares first.
  const left = state.notes.filter(
    (n) => n.source === "received" && !kept.has(n.cm),
  );
  expect(Math.max(...left.map((n) => Number(n.shares)))).toBeLessThan(
    Math.min(
      ...state.notes
        .filter((n) => n.source === "received" && kept.has(n.cm))
        .map((n) => Number(n.shares)),
    ),
  );
  expect(direct.every((n) => kept.has(n.cm))).toBe(true);
  expect(copy.announcedPayments).toEqual(
    state.notes.filter((n) => kept.has(n.cm)).map((n) => decimal(n.cm)),
  );
  expect(copy.activity.map((item) => item.id)).toEqual(
    direct.map((n) => `arrival:${decimal(n.cm)}`),
  );
  // A plan for a payment too small to collect is made again at the next sync.
  expect(copy.autoCollect).toEqual({
    [hx(0xaa02)]: { due: 5, manual: "failed" },
    [hx(0xaa03)]: { due: 7 },
  });
}, 120_000);

it("an account past its headroom by its own records leaves out payments only as far as the size limit", async () => {
  const { session } = await create();
  const [order] = sampleState({ proofBytes: 79_300 }).intents;
  session.vault.sealWallet!.intents = Array.from({ length: 33 }, (_, i) => ({
    ...order,
    id: hx(0xa000 + i),
    nullifiers: [hx(0x1a000 + i)],
  }));
  session.vault.sealWallet!.notes = payments(10_000);
  await saveVault(session);
  const size = savedVaultBytes(session)!;
  expect(size).toBeGreaterThan(LINE);
  expect(size).toBeLessThanOrEqual(MAX_ACCOUNT_BYTES);
  const kept = (await saved(session)).sealWallet!.notes;
  expect(kept.length).toBeGreaterThan(0);
  expect(kept.length).toBeLessThan(10_000);
  expect(kept.at(-1)!.shares).toBe("10000");
}, 120_000);
