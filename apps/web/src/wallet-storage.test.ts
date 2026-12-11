import { beforeEach, expect, it, vi } from "vitest";
import { emptyPositionWalletState, type PositionWalletState } from "@seal-pool/sdk/stark";
import { sampleState, CHAIN_ID, POOL, h32 } from "../test-support/pool-state";
import { rebasePoolState } from "./account-document";
import { replaceVault, saveVault } from "./storage";
import { sealWalletStorage, walletStorage } from "./wallet-storage";
import type { AccountVault, Session } from "./types";

vi.mock("./storage", async (actual) => ({
  ...(await actual<typeof import("./storage")>()),
  saveVault: vi.fn(async () => {}),
}));

const note = (byte: bigint): PositionWalletState["notes"][number] => ({
  position: h32(0x10), shares: "100", cm: h32(Number(byte)), source: "received",
});
const payment = (byte: bigint): PositionWalletState["requests"][number] => ({
  nonce: "0x" + Number(byte).toString(16).padStart(2, "0").repeat(16),
  pre: h32(Number(byte)), purpose: "direct",
});
const state = (notes: bigint[], incoming: bigint[] = []): PositionWalletState => ({
  ...emptyPositionWalletState(CHAIN_ID, POOL), notes: notes.map(note), requests: incoming.map(payment),
});
const rhos = (s?: PositionWalletState) => ({
  notes: s?.notes.map(n => BigInt(n.cm.slice(0,4))).sort(),
  incoming: s?.requests.map(n => BigInt(n.pre.slice(0,4))).sort(),
});
const mainWalletStorage = (session: Session) => sealWalletStorage(session, { chainId: CHAIN_ID, pool: POOL });
let session: Session;
beforeEach(() => {
  vi.mocked(saveVault).mockClear();
  session = {
    accountEpoch: 0,
    vault: { keys: { root: new Uint8Array(32) }, sealWallet: state([1n, 2n]) } as AccountVault,
  } as Session;
});
/** A merge that brings in a payment only another copy held. */
const mergeIn = (rho: bigint) => {
  const vault = structuredClone(session.vault);
  vault.sealWallet!.requests.push(payment(rho));
  replaceVault(session, vault);
};

it("replaces the slot while nothing else wrote it, so the wallet's own removals are kept", async () => {
  const main = await mainWalletStorage(session);
  expect(main.state).toEqual(session.vault.sealWallet);
  expect(main.state).not.toBe(session.vault.sealWallet);
  await main.save(state([1n]));
  await main.save(state([]));
  expect(rhos(session.vault.sealWallet)).toEqual({
    notes: [],
    incoming: [],
  });
  expect(saveVault).toHaveBeenCalledTimes(2);
});

it("merges what a wallet built before a merge saves: its own changes count, and it deletes nothing it never saw", async () => {
  const main = await mainWalletStorage(session);
  // The backup also held note 3, which this wallet never saw.
  const vault = structuredClone(session.vault);
  vault.sealWallet!.requests.push(payment(9n));
  vault.sealWallet!.notes.push(note(3n));
  replaceVault(session, vault);
  // From before the merge: a payment it found meanwhile, and note 2, which it saw, pruned as spent.
  await main.save(state([1n], [7n]));
  expect(rhos(session.vault.sealWallet)).toEqual({
    notes: [1n, 3n],
    incoming: [7n, 9n],
  });
  // Later saves merge the same way: it drops what it had, never what it didn't.
  await main.save(state([], [7n]));
  expect(rhos(session.vault.sealWallet)).toEqual({
    notes: [3n],
    incoming: [7n, 9n],
  });
});

it("keeps what an older wallet saved after the merge, and the newer wallet's own removals", async () => {
  const old = await mainWalletStorage(session);
  mergeIn(9n);
  const rebuilt = await mainWalletStorage(session);
  expect(rhos(rebuilt.state).incoming).toEqual([9n]);
  // The older wallet's sync, under way at the merge, saves last with a payment it found.
  await old.save(state([1n, 2n], [7n]));
  await rebuilt.save(state([1n, 2n], [9n]));
  expect(rhos(session.vault.sealWallet)).toEqual({
    notes: [1n, 2n],
    incoming: [7n, 9n],
  });
  // The newer wallet prunes a spent note and drops an intent it discarded: both stay gone.
  const discarded = { ...state([1n], [9n]), intents: [] };
  const prepared = {
    ...state([1n, 2n], [9n]),
    intents: [
      sampleState().intents![0],
    ],
  };
  await rebuilt.save(prepared);
  await rebuilt.save(discarded);
  expect(rhos(session.vault.sealWallet)).toEqual({
    notes: [1n],
    incoming: [7n, 9n],
  });
  expect(session.vault.sealWallet?.intents).toEqual([]);
});

it("is the version of its own slot only: another owner's saves leave it current", async () => {
  let second = state([4n]);
  const main = await mainWalletStorage(session);
  const extra = walletStorage(
    session,
    "address:1",
    () => second,
    (s) => {
      second = s;
    },
    rebasePoolState,
  );
  await main.save(state([1n]));
  await extra.save(state([]));
  await main.save(state([]));
  expect(rhos(session.vault.sealWallet).notes).toEqual([]);
  expect(rhos(second).notes).toEqual([]);
});

it("refuses to save into a locked account", async () => {
  const main = await mainWalletStorage(session);
  session.locked = true;
  await expect(main.save(state([]))).rejects.toThrow(/locked/);
  expect(rhos(session.vault.sealWallet).notes).toEqual([1n, 2n]);
});
