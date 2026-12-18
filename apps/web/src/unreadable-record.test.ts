/** Input from outside (a payment file, a relayer's status) never leaves the saved account unreadable. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { JsonRpcProvider } from "ethers";
import {
  PoolView,
  PositionWallet,
  relayClient,
  type PoolEvent,
  type StarkHelpers,
} from "@seal-pool/sdk/stark";
import {
  exportAccountFile,
  finishNewAccount,
  prepareNewAccount,
  recoveryPhrase,
  restorePrivateAccount,
  unlockPrivateAccount,
} from "./private-account";
import { KDF_LIMITS } from "./account-file";
import {
  initializeAccountStorage,
  readAccountStorage,
} from "./account-storage";
import { accountLockReleased, saveVault } from "./storage";
import { sealWalletStorage } from "./wallet-storage";
import { loadHelpers } from "./stark-prover";
import {
  encodePaymentLink,
  paymentFileText,
  readPaymentLinkText,
  readPaymentText,
} from "./seal-payments";
import { h32, inFlightRecord } from "../test-support/pool-state";
import type { Config, Session } from "./types";

const POOL = "0x00000000000000000000000000000000000000a1";
const config = {
  version: 1,
  chainId: 11155111,
  pool: "0x0000000000000000000000000000000000000031",
  deploymentId: "unreadable-record-test",
  sealPool: { chainId: 11155111, pool: POOL },
} as unknown as Config;
const USDC = {
  id: "0x" + "11".padStart(64, "0"),
  token: "0x" + "11".padStart(40, "0"),
  mode: "idle",
  symbol: "USDC",
  decimals: 6,
};
const cost = { memoryKiB: KDF_LIMITS.minMemoryKiB, passes: 1 };
const password = "maple orbit kettle violin harbor canyon";
const mem = () => {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    key: (i: number) => [...m.keys()][i] ?? null,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    clear: () => m.clear(),
  };
};
let open: Session[] = [];
beforeEach(async () => {
  const held = new Set<string>();
  vi.stubGlobal("navigator", {
    locks: {
      request: async (
        name: string,
        o: unknown,
        cb?: (l: unknown) => unknown,
      ) => {
        const run = (typeof o === "function" ? o : cb) as (
          l: unknown,
        ) => unknown;
        if (
          held.has(name) &&
          typeof o === "object" &&
          (o as LockOptions).ifAvailable
        )
          return run(null);
        held.add(name);
        try {
          return await run({ name, mode: "exclusive" });
        } finally {
          held.delete(name);
        }
      },
    },
  });
  vi.stubGlobal("localStorage", mem());
  vi.stubGlobal("sessionStorage", mem());
  vi.stubGlobal("indexedDB", new IDBFactory());
  await initializeAccountStorage();
});
afterEach(() => {
  for (const s of open) s.releaseLock?.();
  open = [];
  vi.unstubAllGlobals();
});

async function account() {
  const session = await finishNewAccount(
    await prepareNewAccount(config, password, { cost }),
  );
  open.push(session);
  const h = (await loadHelpers()) as unknown as StarkHelpers;
  const storage = await sealWalletStorage(session, {
    chainId: config.chainId,
    pool: POOL,
  });
  const rpc = new JsonRpcProvider("http://127.0.0.1:1");
  const wallet = new PositionWallet({
    chainId: 11155111n,
    pool: POOL,
    deploymentBlock: 0,
    positions: [USDC as never],
    rpc,
    words: storage.words,
    helpers: h,
    prove: (() => {
      throw new Error("unused");
    }) as never,
    state: storage.state,
    save: storage.save,
  });
  const logs: PoolEvent[] = [
    {
      event: "PositionRegistered",
      positionId: USDC.id,
      token: USDC.token,
      mode: 0,
      index: 0,
      block: 1,
      tx: "0x" + "01".repeat(32),
    },
  ];
  vi.spyOn(wallet.history, "sync").mockImplementation(
    async () => new PoolView({ number: 2, hash: "0x02", timestamp: 24 }, logs),
  );
  rpc.destroy();
  return { session, wallet, h, words: await recoveryPhrase(session) };
}
async function lock(session: Session) {
  session.releaseLock?.();
  await accountLockReleased(session.storageKey);
}
const said = (p: Promise<unknown>) =>
  p.then(
    (r) => {
      const s = (r as { session?: Session }).session;
      if (s) open.push(s);
      return "OK";
    },
    (e: Error) => e.message,
  );

const other = (h: StarkHelpers) => h.accountPk("zoo ".repeat(23) + "vote");
async function reopens(session: Session, words: string) {
  expect(await said(exportAccountFile(session))).toBe("OK");
  await lock(session);
  expect(
    await said(
      unlockPrivateAccount(config, session.address, { password } as never),
    ),
  ).toBe("OK");
  await lock(open.at(-1)!);
  expect(
    await said(restorePrivateAccount(config, words, password, { cost })),
  ).toBe("OK");
}

it.each([
  ["a good claim link", 1, "OK"],
  [
    "a claim link with a key element past the modulus",
    0x7f000001,
    "link key is damaged",
  ],
])(
  "%s",
  async (_name, first, outcome) => {
    const { session, wallet, h, words } = await account();
    const linkKey = h.depositNote(
      "zoo ".repeat(23) + "vote",
      11155111n,
      POOL,
    ).sk;
    const pending = {
      recipientPk: other(h),
      refundPk: other(h),
      rho: [1, 2, 3, 4, 5, 6, 7],
    };
    const { file } = readPaymentLinkText(
      "https://sealpool.app/#claim=" +
        encodePaymentLink({
          format: "seal-payment",
          stack: "hash-based",
          chainId: 11155111,
          pool: POOL,
          position: USDC.id,
          shares: "5",
          commitment: h.noteCommitment(
            USDC.id,
            "5",
            h.pendPre(pending.recipientPk, pending.refundPk, pending.rho),
          ),
          kind: "link",
          pending,
          linkSk: outcome === "OK" ? linkKey : [first, ...linkKey.slice(1)],
        }),
    )!;
    expect(await said(wallet.importPayment(file))).toContain(outcome);
    expect(wallet.state.notes).toHaveLength(outcome === "OK" ? 1 : 0);
    await reopens(session, words);
  },
  60_000,
);

it("a payment file with a field of its own and an uppercase key is kept in the account's form", async () => {
  const { session, wallet, h, words } = await account();
  const refundPk = other(h);
  const rho = [1, 2, 3, 4, 5, 6, 7];
  const { file } = readPaymentText(
    paymentFileText({
      format: "seal-payment",
      stack: "hash-based",
      chainId: 11155111,
      pool: POOL,
      position: USDC.id,
      shares: "5",
      commitment: h.noteCommitment(
        USDC.id,
        "5",
        h.pendPre(wallet.pk, refundPk, rho),
      ),
      kind: "pending",
      pending: {
        recipientPk: wallet.pk,
        refundPk: "0x" + refundPk.slice(2).toUpperCase(),
        rho,
        position: USDC.id,
      } as never,
    }),
  );
  expect(await said(wallet.importPayment(file))).toBe("OK");
  expect(wallet.state.notes[0].pending).toEqual({
    recipientPk: wallet.pk,
    refundPk: refundPk.toLowerCase(),
    rho,
  });
  await reopens(session, words);
}, 60_000);

it.each([
  ["lowercase", "0x" + "ab".repeat(32), "0x" + "ab".repeat(32)],
  ["uppercase", "0x" + "AB".repeat(32), "0x" + "ab".repeat(32)],
  ["malformed", "pending", undefined],
])(
  "a batch slot settled with a %s transaction hash",
  async (_name, transactionHash, kept) => {
    const { session, wallet, words } = await account();
    wallet.state.inFlight.push({
      ...inFlightRecord(0x60, "submitted"),
      transactionHash: undefined,
      route: "batch",
      quoteId: "slot-1",
    });
    await wallet.markInFlight(h32(0x60), "submitted");
    const relay = relayClient({
      url: "https://relayer.example",
      chainId: 11155111n,
      pool: POOL,
      fetch: (async () =>
        Response.json({ state: "settled", transactionHash })) as typeof fetch,
    });
    expect((await relay.status("slot-1")).transactionHash).toBe(kept);
    vi.mocked(wallet.history.sync).mockRejectedValue(new Error("offline"));
    await expect(wallet.followBatch(h32(0x60), relay)).rejects.toThrow(
      "offline",
    );
    // Without a valid hash the action stays submitted until the chain confirms it.
    expect(wallet.state.inFlight[0].state).toBe(
      kept ? "broadcast" : "submitted",
    );
    expect(wallet.state.inFlight[0].transactionHash).toBe(kept);
    await reopens(session, words);
  },
  60_000,
);

it("a record the reader refuses fails the save, and the last good copy still opens", async () => {
  const { session, words } = await account();
  const before = await readAccountStorage(session.storageKey);
  expect(before).toBeTruthy();
  const { notes } = session.vault.sealWallet!;
  notes.push({
    position: USDC.id,
    shares: "5",
    cm: "0x" + "AB".repeat(32),
    blind: [1, 2, 3, 4, 5, 6, 7],
    source: "received",
  });
  await expect(saveVault(session)).rejects.toThrow("nothing was saved");
  expect(await readAccountStorage(session.storageKey)).toBe(before);
  notes.pop();
  await reopens(session, words);
}, 60_000);

it("also checks the encoded app records before replacing the last good copy", async () => {
  const { session } = await account();
  const before = await readAccountStorage(session.storageKey);
  // A non-list would fail checkVault on the next unlock.
  session.vault.transactions = {} as never;
  await expect(saveVault(session)).rejects.toThrow("nothing was saved");
  expect(await readAccountStorage(session.storageKey)).toBe(before);
});
