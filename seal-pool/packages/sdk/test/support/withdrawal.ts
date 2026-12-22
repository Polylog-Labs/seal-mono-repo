// Withdrawal state-machine tests use synthetic prover replies and an in-memory
// pool. The SDK fork tests exercise the pinned prover and real receipts.
import { onTestFinished, vi } from "vitest";
import { JsonRpcProvider, Mnemonic } from "ethers";
import { PoolView, type PoolEvent } from "../../src/stark/history.js";
import type {
  PositionActionRelay,
  RelayStatus,
} from "../../src/stark/relay.js";
import { BATCH_TAG } from "../../src/stark/relayEnvelope.js";
import {
  PositionWallet,
  emptyPositionWalletState,
  type HeldNote,
  type PositionWalletState,
} from "../../src/stark/wallet.js";
import { nodeProve, type TransactWitness } from "../../src/stark/types.js";
import { loadNodeProver, treeRoot } from "../../src/stark/testProver.js";

/** The transaction the relay stand-ins report. */
export const SENT_TX = "0x" + "d1".repeat(32);

const h = await loadNodeProver();

const WORDS = Mnemonic.fromEntropy(new Uint8Array(32)).phrase;
const CHAIN = 11155111n;
const POOL = "0x00000000000000000000000000000000000000a1";
const RELAYER = "0x00000000000000000000000000000000000000b2";
export const RECIPIENT = "0x00000000000000000000000000000000000000c3";
export const USDC = {
  id: "0x0000000000000000000000000000000000000000000000000000000000000011",
  token: "0x0000000000000000000000000000000000000011",
  mode: "idle",
  symbol: "USDC",
  decimals: 6,
} as const;
export const hex = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;

const roots = new Map<number, string>();
/** The root of the first `leaves` deposits of `pool`: the root a witness names. */
export const rootOf = (leaves: number) => {
  let root = roots.get(leaves);
  if (!root) {
    root = treeRoot(
      h,
      Array.from({ length: leaves }, (_, i) => hex(0x1000 + i)),
    );
    roots.set(leaves, root);
  }
  return root;
};

/** A pool of `leaves` deposits, all under one committed root. */
export const pool = (leaves: number, timestamp = 1_000) =>
  new PoolView({ number: 7, hash: "0x07", timestamp }, [
    ...Array.from(
      { length: leaves },
      (_, i): PoolEvent => ({
        event: "Deposit",
        positionId: USDC.id,
        cm: hex(0x1000 + i),
        leaf: i,
        amount: "1",
        shares: "1",
        hint: hex(0),
        block: 1,
        index: i,
        tx: "0x",
      }),
    ),
    {
      event: "RootCommitted",
      root: rootOf(leaves),
      leaves,
      block: 2,
      index: 0,
      tx: "0x",
    },
  ]);

export const note = (index: number, shares: bigint): HeldNote => ({
  index,
  shares,
  position: USDC.id,
  nf: hex(0xf000 + index),
  cm: hex(0x1000 + index),
  file: { sk: [], blind: [] },
  spent: false,
  kind: "note",
  source: "words",
});

type PublicInputs = Pick<
  TransactWitness,
  "inIndex" | "fee" | "publicOut" | "actionHash" | "root"
>;

export function wallet({
  change,
  chainId = CHAIN,
}: { change?: bigint; chainId?: bigint } = {}) {
  // Each slot spends its own input. A retry over the same leaf must name
  // the same nullifier, even when the wallet changes the settlement route.
  const prove = vi.fn(
    (
      method: "batch" | "transact",
      { inIndex: [leaf], fee, root }: PublicInputs,
    ) => {
      const cm = [hex(0xa000 + leaf), hex(0xa100 + leaf), hex(0xa200 + leaf)];
      return {
        method,
        root,
        nf: [hex(0xf000 + leaf), hex(0xe000 + leaf)],
        cm,
        changeNote:
          change === undefined
            ? undefined
            : {
                sk: [],
                blind: [],
                position: USDC.id,
                shares: change.toString(),
                cm: cm[1],
              },
        relayer: RELAYER,
        recipient: RECIPIENT,
        fee: fee ?? "0",
        actionHash: method === "batch" ? BATCH_TAG : hex(0),
        memoHash: hex(0),
        hint: hex(0),
        expiry: 2000,
        publicValues: [],
        proof: "0x01",
        ...(method === "batch" ? {} : { calldata: "0x02" }),
      };
    },
  );
  // Keep the witness, including the account words, out of mock calls.
  function inputs(text: string): PublicInputs {
    const witness = JSON.parse(text) as TransactWitness;
    const { inIndex, fee, publicOut, root } = witness;
    return {
      inIndex,
      fee,
      publicOut,
      root,
      ...("actionHash" in witness ? { actionHash: witness.actionHash } : {}),
    };
  }
  const rpc = new JsonRpcProvider("http://127.0.0.1:1");
  onTestFinished(() => rpc.destroy());
  const view = pool(64);
  const saved: PositionWalletState[] = [];
  const w = new PositionWallet({
    chainId,
    pool: POOL,
    deploymentBlock: 0,
    positions: [USDC],
    rpc,
    words: WORDS,
    helpers: h,
    prove: nodeProve({
      proveTransact: (text) => prove("transact", inputs(text)),
      proveBatch: (text) => prove("batch", inputs(text)),
      proveConsolidate: () => {
        throw new Error("Unexpected consolidation");
      },
    }),
    proofsVerifiedByProver: true,
    state: emptyPositionWalletState(chainId, POOL),
    save: async (state) => void saved.push(state),
    pollMilliseconds: 1,
  });
  w.sync = async () => view;
  const internals = w as unknown as {
    pool: unknown;
    spendable(): HeldNote[];
    notes(): HeldNote[];
    landed(): Promise<PoolView>;
  };
  internals.pool = {
    previewRedeem: async (_: bigint, shares: bigint) => shares,
    currentRoot: async () => rootOf(64),
    nextIndex: async () => 64n,
  };
  internals.spendable = () => [note(61, 100n)];
  internals.notes = () => [note(61, 100n)];
  internals.landed = async () => view;
  return { w, internals, prove, saved, rpc };
}

export const relayOf = (
  route: "batch" | "direct",
  publicFee: bigint,
  submit = vi.fn(
    async (): Promise<{ status?: RelayStatus; transactionHash?: string }> =>
      route === "batch"
        ? { status: { state: "queued" } }
        : { transactionHash: SENT_TX },
  ),
): PositionActionRelay => ({
  route,
  quoteId: route === "batch" ? "ab".repeat(32) : "cd".repeat(32),
  executor: RELAYER,
  deadline: 2000n,
  feePosition: USDC.id,
  publicFee,
  submit,
});
