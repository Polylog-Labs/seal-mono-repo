/**
 * Payments others make to the account and the saved vault's size. Anyone who knows its address can
 * pay it, and every payment found was kept in the saved account: about 13,500 payments of dust
 * (some 0.5 ETH of gas on Base) passed MAX_ACCOUNT_BYTES, after which no save fit, so no sync and
 * no withdrawal went through, and a restore from the words failed the same way. Past its headroom a
 * saved vault now leaves out the records of payments collected or taken back, then of payments the
 * app classed as too small to collect, with the app records that name only them, and no other
 * unspent payment (storage.ts `roomyVault`, `PositionWallet.leaveOut`).
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { JsonRpcProvider } from "ethers";
import {
  PoolView,
  PositionWallet,
  memoHash,
  type LeaveOutRecord,
  type MemoNote,
  type PoolEvent,
  type PositionWalletState,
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
  keepLeaveOutOrder,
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
const WETH = {
  id: hx(0x12),
  token: "0x" + "12".repeat(20),
  mode: "idle",
  symbol: "WETH",
  decimals: 18,
} as const;
const PAYER = "zoo ".repeat(23) + "vote";
const CHAIN = BigInt(SEAL.chainId);
/** What a save refuses past MAX_ACCOUNT_BYTES (`VaultSizeError`). */
const TOO_LARGE = "larger than a saved account can hold";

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
      event: "PositionRegistered",
      positionId: WETH.id,
      token: WETH.token,
      mode: 0,
      index: 1,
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
      index: 2,
      block: 1,
      tx: hx(2),
    },
    {
      event: "RootCommitted",
      root: treeRoot(h, [cm]),
      leaves: 1,
      index: 3,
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
  /** `count` payments of `shares` of `asset` each; their commitments. */
  const pay = (count: number, shares: string, asset: { id: string } = USDC) => {
    const made: string[] = [];
    for (let i = 0; i < count; i++) {
      const rho = [1_000_000_000 + actions, 1, 2, 3, 4, 5, 6];
      const pre = h.pendPre(pk, refundPk, rho);
      const note = h.noteCommitment(asset.id, shares, pre).toLowerCase();
      const memo = hx(0x5000_0000 + actions);
      memos.set(memoHash(memo).toLowerCase(), memo);
      notes.set(memo, {
        position: asset.id,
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
      positions: [USDC, WETH],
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

/**
 * Classes the payments of the notes `nullifiers` as too small to collect, as auto-collect does
 * with one worth less than 25 claim fees (`admitPayment`).
 */
function classSmall(session: Session, nullifiers: Iterable<string>) {
  const schedule = { ...session.vault.autoCollect };
  for (const nf of nullifiers) schedule[nf] = { due: 0, manual: "small" };
  session.vault.autoCollect = schedule;
}

it("payments too small to collect never stop the account from saving: syncs, a withdrawal and a restore from the words go on", async () => {
  const { session, phrase } = await create();
  const words = (await sealWalletStorage(session, SEAL)).words;
  const { savings, pay, open } = pool(words);
  const sdk = await open(session);
  await sdk.sync();
  /** The dust `view` holds: payments of one share. */
  const dust = (view: PoolView) =>
    sdk
      .notes(view)
      .filter((n) => n.kind === "claimable" && n.shares === 1n)
      .map((n) => n.nf);

  // 0.000001 USDC each, more than a saved account holds, and one real payment among them.
  // Auto-collect classes the dust as too small to collect once a sync has found it.
  pay(6_000, "1");
  classSmall(session, dust(await sdk.sync()));
  const [real] = pay(1, "1000000000");
  pay(6_000, "1");
  let view = await sdk.sync();
  expect(savedVaultBytes(session)).toBeLessThanOrEqual(LINE);
  // The real payment is planned to be collected, not classed as too small.
  const realNf = sdk.notes(view).find((n) => n.cm === real)!.nf;
  session.vault.autoCollect = {
    ...session.vault.autoCollect,
    [realNf]: { due: Date.now() + 60_000 },
  };
  classSmall(session, dust(view));
  pay(6_000, "1");
  view = await sdk.sync();
  expect(savedVaultBytes(session)).toBeLessThanOrEqual(LINE);
  classSmall(session, dust(view));
  await saveVault(session);
  expect(savedVaultBytes(session)).toBeLessThanOrEqual(LINE);
  // The open account holds every payment; the saved one the real one and as much dust as fits.
  expect(sdk.state.notes).toHaveLength(18_001);
  const copy = await saved(session);
  const kept = new Set(copy.sealWallet!.notes.map((n) => n.cm));
  expect(kept).toContain(real);
  expect(kept.size).toBeGreaterThan(6_000);
  expect(kept.size).toBeLessThan(18_001);
  expect(
    sdk.state.notes
      .filter((n) => !kept.has(n.cm))
      .every((n) => n.shares === "1"),
  ).toBe(true);
  // A payment's plan goes with its record; the others stay.
  const plans = Object.keys(copy.autoCollect ?? {});
  expect(plans).toContain(realNf);
  expect(plans).toHaveLength(kept.size);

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

  // Another device, from the 24 words: the memos bring every payment back at once. None is
  // classed yet, so the first save is refused as before and the last copy stays; once
  // auto-collect classes the dust, the account saves and syncs.
  await freshDevice();
  const restored = track(
    (await restorePrivateAccount(config, phrase, password, { cost })).session,
  );
  const other = await open(restored);
  await expect(other.sync()).rejects.toThrow(TOO_LARGE);
  expect(other.state.notes).toHaveLength(18_001);
  const dustCms = new Set(
    other.state.notes.filter((n) => n.shares === "1").map((n) => n.cm),
  );
  classSmall(
    restored,
    (other.leaveOut() ?? [])
      .filter((record) => dustCms.has(record.cm))
      .flatMap((record) => record.unspent),
  );
  await saveVault(restored);
  expect(savedVaultBytes(restored)).toBeLessThanOrEqual(LINE);
  expect((await saved(restored)).sealWallet!.notes.map((n) => n.cm)).toContain(
    real,
  );
  await other.sync();
}, 300_000);

it("the wallet lists payments collected or taken back as spent and the others with their unspent leaves, none an order or action holds, and nothing before its first sync", async () => {
  const { session } = await create();
  const words = (await sealWalletStorage(session, SEAL)).words;
  const { pay, spend, open } = pool(words);
  const sdk = await open(session);
  expect(sdk.leaveOut()).toBeUndefined();
  const [small] = pay(1, "5");
  const [large] = pay(1, "900");
  const [takenBack] = pay(1, "700");
  const [held] = pay(1, "3");
  const [ordered] = pay(1, "4");
  const view = await sdk.sync();
  const nf = (cm: string) => sdk.notes(view).find((n) => n.cm === cm)!.nf;
  // Its payer took one back; an action in flight spends another, an open order a third.
  spend(nf(takenBack));
  await sdk.sync();
  sdk.state.inFlight.push({
    ...inFlightRecord(0x60, "proved"),
    nullifiers: [nf(held), hx(0x61)],
    notes: [held],
  });
  const [order] = sampleState().intents;
  sdk.state.intents.push({
    ...order,
    id: hx(0x70),
    nullifiers: [nf(ordered)],
    expiresAt: 1_000_000,
  });
  expect(sdk.leaveOut()).toEqual([
    { cm: small, nullifiers: [nf(small)], unspent: [nf(small)] },
    { cm: large, nullifiers: [nf(large)], unspent: [nf(large)] },
    { cm: takenBack, nullifiers: [nf(takenBack)], unspent: [] },
  ]);
});

it("a valuable payment stays in a vault past its headroom however many payments of less worth in another token there are", async () => {
  const { session } = await create();
  const words = (await sealWalletStorage(session, SEAL)).words;
  const { pay, open } = pool(words);
  const sdk = await open(session);
  await sdk.sync();
  // Half an ether: fewer token units than any of the dollar payments that follow.
  const [ether] = pay(1, "500000000000000000", WETH);
  pay(6_900, "1000000");
  await sdk.sync();
  pay(6_900, "1000000");
  const view = await sdk.sync();
  // Past the line with nothing classed: no unspent payment leaves, and the vault saves up to its
  // size limit.
  const full = savedVaultBytes(session)!;
  expect(full).toBeGreaterThan(LINE);
  expect(full).toBeLessThanOrEqual(MAX_ACCOUNT_BYTES);
  expect((await saved(session)).sealWallet!.notes).toHaveLength(13_801);
  // Auto-collect classes the dollar payments as too small to collect; the half ether is planned.
  classSmall(
    session,
    sdk
      .notes(view)
      .filter(
        (n) => n.kind === "claimable" && BigInt(n.position) === BigInt(USDC.id),
      )
      .map((n) => n.nf),
  );
  await saveVault(session);
  expect(savedVaultBytes(session)).toBeLessThanOrEqual(LINE);
  const kept = new Set(
    (await saved(session)).sealWallet!.notes.map((n) => n.cm),
  );
  expect(kept).toContain(ether);
  expect(kept.size).toBeLessThan(13_801);
}, 300_000);

/** `count` payments others made, from commitment `from` on, `shares` of them each. */
const payments = (
  count: number,
  from: number,
  source: "received" | "direct" = "received",
) =>
  Array.from({ length: count }, (_, i) => ({
    position: h32(0x10),
    shares: String(i + 1),
    cm: hx(from + i),
    blind: [1, 2, 3, 4, 5, 6, 7],
    source,
  }));
/** The nullifier of the one note of commitment `cm` in these tests. */
const nfOf = (cm: string) => hx(Number(BigInt(cm)) + 0x900_0000);
/** The wallet's list for `state`: the payments of `spent` collected or taken back, the rest unspent. */
const listed = (
  state: PositionWalletState,
  spent: ReadonlySet<string>,
): LeaveOutRecord[] =>
  state.notes.map((n) => ({
    cm: n.cm,
    nullifiers: [nfOf(n.cm)],
    unspent: spent.has(n.cm) ? [] : [nfOf(n.cm)],
  }));
const decimal = (cm: string) => BigInt(cm).toString();
const arrival = (cm: string): Activity => ({
  id: `arrival:${decimal(cm)}`,
  kind: "receive",
  token: "USDC",
  amount: "1 USDC",
  timestamp: 1,
  txHash: "",
  address: 0,
});

it("a vault past its headroom leaves out payments collected or taken back first, then those too small to collect, and never another unspent one", async () => {
  const { session } = await create();
  const state = session.vault.sealWallet!;
  const spent = payments(6_000, 0x10_0000);
  const small = payments(4_000, 0x20_0000);
  const others = payments(13_000, 0x30_0000);
  state.notes = [...spent, ...small, ...others];
  const spentCms = new Set(spent.map((n) => n.cm));
  keepLeaveOutOrder(session, () => listed(session.vault.sealWallet!, spentCms));
  classSmall(
    session,
    small.map((n) => nfOf(n.cm)),
  );
  // What names only collected payments goes with them.
  session.vault.announcedPayments = spent.map((n) => decimal(n.cm));
  session.vault.activity = spent.slice(0, 3).map((n) => arrival(n.cm));
  const plans = structuredClone(session.vault.autoCollect);
  const before = structuredClone(state);
  await saveVault(session);
  expect(savedVaultBytes(session)).toBeLessThanOrEqual(LINE);
  expect(session.vault.sealWallet).toEqual(before);
  let copy = await saved(session);
  let kept = new Set(copy.sealWallet!.notes.map((n) => n.cm));
  // Collected payments alone make the room: every unspent one stays, with its plan.
  expect(spent.some((n) => !kept.has(n.cm))).toBe(true);
  expect([...small, ...others].every((n) => kept.has(n.cm))).toBe(true);
  expect(copy.announcedPayments).toEqual(
    spent.filter((n) => kept.has(n.cm)).map((n) => decimal(n.cm)),
  );
  expect(copy.activity).toEqual([]);
  expect(copy.autoCollect).toEqual(plans);

  // Too many for collected payments alone: those too small to collect go next, with their plans,
  // and no other unspent payment, however small.
  const more = payments(7_000, 0x40_0000);
  state.notes.push(...more);
  await saveVault(session);
  expect(savedVaultBytes(session)).toBeLessThanOrEqual(LINE);
  copy = await saved(session);
  kept = new Set(copy.sealWallet!.notes.map((n) => n.cm));
  expect(spent.every((n) => !kept.has(n.cm))).toBe(true);
  const smallOut = small.filter((n) => !kept.has(n.cm));
  expect(smallOut.length).toBeGreaterThan(0);
  expect(smallOut.length).toBeLessThan(small.length);
  expect([...others, ...more].every((n) => kept.has(n.cm))).toBe(true);
  expect(Object.keys(copy.autoCollect ?? {}).sort()).toEqual(
    small
      .filter((n) => kept.has(n.cm))
      .map((n) => nfOf(n.cm))
      .sort(),
  );
}, 120_000);

it("past its headroom even without every collected and too-small payment, a vault saves up to the size limit; past that the save fails and the last copy stays", async () => {
  const { session } = await create();
  const state = session.vault.sealWallet!;
  const spent = payments(3_000, 0x10_0000);
  const small = payments(3_000, 0x20_0000);
  const others = payments(25_000, 0x30_0000);
  state.notes = [...spent, ...small, ...others];
  keepLeaveOutOrder(session, () =>
    listed(session.vault.sealWallet!, new Set(spent.map((n) => n.cm))),
  );
  classSmall(
    session,
    small.map((n) => nfOf(n.cm)),
  );
  await saveVault(session);
  const size = savedVaultBytes(session)!;
  expect(size).toBeGreaterThan(LINE);
  expect(size).toBeLessThanOrEqual(MAX_ACCOUNT_BYTES);
  const kept = new Set(
    (await saved(session)).sealWallet!.notes.map((n) => n.cm),
  );
  expect(spent.every((n) => !kept.has(n.cm))).toBe(true);
  expect(others.every((n) => kept.has(n.cm))).toBe(true);

  const last = await readAccountStorage(session.storageKey);
  state.notes.push(...payments(6_000, 0x40_0000));
  await expect(saveVault(session)).rejects.toThrow(TOO_LARGE);
  expect(await readAccountStorage(session.storageKey)).toBe(last);
  expect(savedVaultBytes(session)).toBe(size);
}, 120_000);

it("without the wallet's list nothing leaves a vault past its headroom, an open order's note included: it saves up to the size limit", async () => {
  const { session } = await create();
  const state = session.vault.sealWallet!;
  const notes = payments(18_000, 0x10_0000);
  // An open order spends a direct payment's note, the smallest there is.
  const direct = { ...payments(1, 0x50_0000, "direct")[0], shares: "1" };
  const [order] = sampleState().intents;
  state.intents = [{ ...order, id: hx(0xa000), nullifiers: [nfOf(direct.cm)] }];
  state.notes = [...notes, direct];
  classSmall(
    session,
    notes.map((n) => nfOf(n.cm)),
  );
  // No wallet has saved in this session; one has, before its first sync; its list fails.
  const orders = [
    undefined,
    () => undefined,
    () => {
      throw new Error("unreadable");
    },
  ];
  for (const list of orders) {
    if (list) keepLeaveOutOrder(session, list);
    await saveVault(session);
    const size = savedVaultBytes(session)!;
    expect(size).toBeGreaterThan(LINE);
    expect(size).toBeLessThanOrEqual(MAX_ACCOUNT_BYTES);
    const copy = await saved(session);
    expect(copy.sealWallet!.notes).toHaveLength(18_001);
    expect(Object.keys(copy.autoCollect ?? {})).toHaveLength(18_000);
  }
}, 120_000);

it("a payment an open order, RFQ leg or action in flight names stays in a vault past its headroom, whatever the wallet's list says", async () => {
  const { session } = await create();
  const state = session.vault.sealWallet!;
  const notes = payments(25_000, 0x10_0000);
  const [ended, ordered, traded, acting] = notes;
  state.notes = notes;
  const sample = sampleState();
  state.intents = [
    { ...sample.intents[0], id: hx(0xa000), nullifiers: [nfOf(ordered.cm)] },
  ];
  state.legs = [{ ...sample.legs[0], nullifiers: [nfOf(traded.cm)] }];
  state.inFlight = [
    {
      ...inFlightRecord(0x60, "broadcast"),
      nullifiers: [nfOf(acting.cm), hx(0x61)],
      notes: [acting.cm],
    },
    // Ended long ago: it holds nothing.
    {
      ...inFlightRecord(0x70, "mined"),
      nullifiers: [nfOf(ended.cm), hx(0x71)],
      notes: [ended.cm],
    },
  ];
  // The wallet lists every payment as collected: its list can be newer than the vault it saves.
  keepLeaveOutOrder(session, () =>
    listed(session.vault.sealWallet!, new Set(notes.map((n) => n.cm))),
  );
  await saveVault(session);
  expect(savedVaultBytes(session)).toBeLessThanOrEqual(LINE);
  const kept = new Set(
    (await saved(session)).sealWallet!.notes.map((n) => n.cm),
  );
  expect(kept.has(ended.cm)).toBe(false);
  expect(kept.has(ordered.cm)).toBe(true);
  expect(kept.has(traded.cm)).toBe(true);
  expect(kept.has(acting.cm)).toBe(true);
}, 120_000);
