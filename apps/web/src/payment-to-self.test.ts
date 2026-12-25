/**
 * A reclaimable payment to the account's own address: its key may both collect it at once and take
 * it back after seven days, so it is offered for collection and either works, on the device that
 * sent it, once its link is opened there, and after two devices' copies merge.
 */
import { expect, it, vi } from "vitest";
import { JsonRpcProvider, toBeHex } from "ethers";
import {
  PoolView,
  PositionWallet,
  emptyPositionWalletState,
  encodeSealAddress,
  memoHash,
  wordKeys,
  type PoolEvent,
  type PositionActionRelay,
  type PositionWalletState,
  type TransactResult,
  type TransactWitness,
} from "@seal-pool/sdk/stark";
import {
  loadNodeProver,
  treeRoot,
} from "../../../seal-pool/packages/sdk/src/stark/testProver";
import { SealAccountWallet } from "./seal-account";
import { mergePoolStates } from "./account-document";
import { decodePaymentLink, encodePaymentLink } from "./seal-payments";
import { contactAddressProblem } from "./contacts";

const h = await loadNodeProver();
const ME = "abandon ".repeat(23) + "art";
const POOL = "0x00000000000000000000000000000000000000a1";
const hex = (n: number) => toBeHex(n, 32);
const USDC = {
  id: hex(0x11),
  token: toBeHex(0x11, 20),
  mode: "idle",
  symbol: "USDC",
  decimals: 6,
} as const;
const own = encodeSealAddress({
  pk: h.accountPk(ME),
  viewingKey: wordKeys(ME).viewing.publicKey,
});
const DAY = 86_400;
/** When the first root over the payment was committed. */
const COMMITTED = 2_000;

/** One account's pool: 100 shares deposited; every relayed action lands at once under a new root. */
function world(chain: bigint) {
  const deposit = h.depositNote(ME, chain, POOL);
  const leaves = [h.noteCommitment(USDC.id, "100", deposit.pre!)];
  const logs: PoolEvent[] = [
    {
      event: "PositionRegistered",
      positionId: USDC.id,
      token: USDC.token,
      mode: 0,
      index: 0,
      block: 1,
      tx: hex(1),
    },
    {
      event: "Deposit",
      positionId: USDC.id,
      cm: leaves[0],
      leaf: 0,
      amount: "100",
      shares: "100",
      hint: deposit.depositHint!,
      index: 1,
      block: 1,
      tx: hex(2),
    },
    {
      event: "RootCommitted",
      root: treeRoot(h, leaves),
      leaves: 1,
      index: 2,
      block: 1,
      tx: hex(3),
    },
  ];
  const clock = { time: 1_000 };
  const memos = new Map<string, string>();
  let made = 0;
  const open = (
    state: PositionWalletState = emptyPositionWalletState(chain, POOL),
  ) => {
    const rpc = new JsonRpcProvider("http://127.0.0.1:1");
    rpc.destroy();
    const sdk = new PositionWallet({
      chainId: chain,
      pool: POOL,
      deploymentBlock: 0,
      positions: [USDC],
      rpc,
      words: ME,
      helpers: h,
      prove: (() => {
        throw new Error("unused");
      }) as never,
      state,
      pollMilliseconds: 1,
      save: async () => {},
      memos: {
        get: async (hash: string) => memos.get(hash),
        put: async () => {},
      } as never,
    });
    vi.spyOn(sdk.history, "sync").mockImplementation(
      async () =>
        new PoolView(
          { number: clock.time, hash: hex(clock.time), timestamp: clock.time },
          [...logs],
        ),
    );
    vi.spyOn(sdk.pool, "rootTime" as never).mockImplementation((async () =>
      BigInt(COMMITTED)) as never);
    Object.assign(sdk, {
      proveTransact: async (witness: TransactWitness & { root: string }) => {
        const nf = sdk
          .notes(await sdk.sync())
          .find((n) => n.index === witness.inIndex[0])!.nf;
        const fresh = () => hex(0x7000 + made++);
        const cm = [fresh(), fresh(), fresh()];
        let paymentNote;
        if (witness.toPendingPk) {
          const opening = {
            recipientPk: witness.toPendingPk,
            refundPk: sdk.pk,
            rho: h.noteSecret(ME, chain, POOL, "payment.rho", nf, 0),
          };
          const pre = h.pendPre(
            opening.recipientPk,
            opening.refundPk,
            opening.rho,
          );
          cm[0] = h
            .noteCommitment(USDC.id, witness.toShares!, pre)
            .toLowerCase();
          paymentNote = {
            ...opening,
            position: USDC.id,
            shares: witness.toShares,
            cm: cm[0],
            sk: [1, 2, 3, 4, 5, 6, 7, 8],
          };
        }
        return {
          result: {
            method: "transact",
            root: witness.root,
            nf: [nf, fresh()],
            cm,
            expiry: witness.expiry,
            calldata: "0x",
            hint: hex(0),
            paymentNote,
          } as unknown as TransactResult,
          ms: 1,
        };
      },
    });
    return new SealAccountWallet(sdk, rpc);
  };
  const relay = (): PositionActionRelay => ({
    executor: toBeHex(0xb2, 20),
    deadline: BigInt(clock.time + 600),
    feePosition: USDC.id,
    submit: async (_operation, proof, memo) => {
      const p = proof as TransactResult;
      memos.set(memoHash(memo), memo);
      const tx = hex(0x600 + logs.length);
      logs.push({
        event: "Transact",
        nf: p.nf,
        cm: p.cm,
        firstIndex: leaves.length,
        memoHash: memoHash(memo),
        hint: hex(0),
        index: logs.length,
        block: 2,
        tx,
      });
      leaves.push(...p.cm);
      logs.push({
        event: "RootCommitted",
        root: treeRoot(h, leaves),
        leaves: leaves.length,
        index: logs.length,
        block: 2,
        tx: hex(0x900 + logs.length),
      });
      clock.time = Math.max(clock.time + 12, COMMITTED);
      return { transactionHash: tx };
    },
  });
  return { clock, open, relay };
}

it.each([1n, 8453n])(
  "chain %s: a payment to the own address is offered for collection, and collected",
  async (chain) => {
    const { open, relay } = world(chain);
    const wallet = open();
    // The Send form accepts the account's own address.
    expect(contactAddressProblem(own, Number(chain))).toBeUndefined();
    const sent = await wallet.transfer(undefined, USDC.id, 40n, own, relay());
    const cm = BigInt(sent.commitment);
    expect(wallet.paymentStates.get(cm)).toBe("pending");
    expect(wallet.claimable.map((n) => [n.proof.leaf, n.note.value])).toEqual([
      [cm, 40n],
    ]);
    const [row] = wallet.claimable;
    await wallet.claim(undefined, row.proof.leaf, relay(), row.nf);
    expect(wallet.view!.isSpent(row.nf)).toBe(true);
    expect(wallet.claimable).toEqual([]);
    expect(wallet.paymentStates.get(cm)).toBe("reclaimed");
  },
);

it.each([1n, 8453n])(
  "chain %s: once its link is opened, a payment to the own address is listed once and taken back after seven days",
  async (chain) => {
    const { clock, open, relay } = world(chain);
    const wallet = open();
    const sent = await wallet.transfer(undefined, USDC.id, 40n, own, relay());
    const cm = BigInt(sent.commitment);
    // The receipt's link, opened in the same account.
    const { file } = decodePaymentLink(encodePaymentLink(sent.file));
    expect(await wallet.importPayment(file)).toMatchObject({ onChain: true });
    expect(wallet.claimable.map((n) => n.proof.leaf)).toEqual([cm]);
    expect(wallet.paymentStates.get(cm)).toBe("pending");
    clock.time = COMMITTED + 7 * DAY + 1;
    await wallet.sync();
    expect(wallet.paymentStates.get(cm)).toBe("reclaimable");
    await wallet.reclaim(undefined, cm, relay());
    expect(wallet.paymentStates.get(cm)).toBe("reclaimed");
    expect(wallet.claimable).toEqual([]);
  },
);

it("two devices: after their copies merge, a payment to the own address is collected or taken back", async () => {
  const { clock, open, relay } = world(1n);
  const a = open();
  const sent = await a.transfer(undefined, USDC.id, 40n, own, relay());
  const cm = BigInt(sent.commitment);
  // The other device finds the payment by its memo.
  const b = open();
  await b.sync();
  expect(b.claimable.map((n) => n.proof.leaf)).toEqual([cm]);
  // An account file or a relayer backup merges the two copies.
  const merged = open(mergePoolStates(a.sdk.state, b.sdk.state));
  await merged.sync();
  expect(merged.claimable.map((n) => n.proof.leaf)).toEqual([cm]);
  clock.time = COMMITTED + 7 * DAY + 1;
  await merged.sync();
  expect(merged.paymentStates.get(cm)).toBe("reclaimable");
  await merged.reclaim(undefined, cm, relay());
  expect(merged.paymentStates.get(cm)).toBe("reclaimed");
  expect(merged.claimable).toEqual([]);
});
