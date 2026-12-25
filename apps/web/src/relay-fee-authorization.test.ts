// What a relayer may take from a relayed action, on Ethereum and on Base: the wallet's own fee
// limit refuses an abusive quote before anything is proved, and a proof never pays more than the
// fee the person reviewed. Ported from the red team's reproduction of the Base fee gap.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Interface, JsonRpcProvider, ZeroAddress, toBeHex } from "ethers";
import {
  PoolView,
  PositionWallet,
  RelayFeeRoseError,
  emptyPositionWalletState,
  encodeSealAddress,
  spendingKeyPk,
  wordKeys,
  type PoolEvent,
  type PositionActionRelay,
  type PositionPaymentFile,
  type PositionWalletState,
  type TransactWitness,
} from "@seal-pool/sdk/stark";
import {
  loadNodeProver,
  treeRoot,
} from "../../../seal-pool/packages/sdk/src/stark/testProver";
import { rootPricedRelay } from "./order-notes";
import { SealAccountWallet } from "./seal-account";
import { sealErrorText } from "./seal-errors";
import { accountRpc } from "./rpc";
import type { Config } from "./types";

const NOW = 10_000_000;
vi.mock("./rpc", () => ({
  accountRpc: vi.fn(),
  latestBlock: vi.fn(async () => ({
    number: 33,
    timestamp: 10_000_000,
    baseFeePerGas: 8n,
  })),
}));

const h = await loadNodeProver();
const ME = "abandon ".repeat(23) + "art";
const THEM = "zoo ".repeat(23) + "vote";
const POOL = "0x00000000000000000000000000000000000000A1";
const hex = (n: number | bigint) => toBeHex(n, 32);
// ETH idle, so neither chain needs a token price feed. 18 decimals.
const ETH = { id: hex(0), token: ZeroAddress, mode: "idle", symbol: "ETH", decimals: 18 } as const;
const ONE = 10n ** 18n;
const relayer = "0x" + "2".repeat(40);
const submissionKey = "3".repeat(64);
const to = encodeSealAddress({
  pk: h.accountPk(THEM),
  viewingKey: wordKeys(THEM).viewing.publicKey,
});
const exceeds = "This relayer fee exceeds the wallet’s independently calculated limit.";

const configOf = (chainId: number) =>
  ({
    chainId,
    relayerUrl: "https://relay.example",
    relayerSubmissionKey: submissionKey,
    sealPool: { pool: POOL, positions: [{ ...ETH }] },
  }) as unknown as Config;

/** A relayer that asks what it likes: `fee(newRoot)` in shares. */
function hostileRelayer(chainId: number, fee: (newRoot: boolean) => bigint) {
  const asked: { newRoot: boolean; fee: bigint }[] = [];
  const info = {
    stack: "hash-based",
    chainId: String(chainId),
    pool: POOL,
    relayer,
    operations: ["transfer", "withdraw", "consolidate", "convert"],
    submissionKey,
  };
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url.endsWith("/relay/info")) return Response.json(info);
    if (!url.endsWith("/relay/quote")) return new Response("{}", { status: 503 });
    const request = JSON.parse(String(init?.body));
    const newRoot = !!request.newRoot;
    asked.push({ newRoot, fee: fee(newRoot) });
    return Response.json({
      ...info,
      id: (newRoot ? "4" : "5").repeat(64),
      operation: request.operation,
      feePosition: ETH.id,
      fee: String(fee(newRoot)),
      feeNote: { pre: hex(0x77) },
      newRoot,
      deadline: String(NOW + 300),
      route: "direct",
      transport: "private-queue",
      sizeClass: 98304,
    });
  });
  return asked;
}

function openWallet(chainId: number, logs: PoolEvent[], state?: PositionWalletState) {
  const rpc = new JsonRpcProvider("http://127.0.0.1:1");
  rpc.destroy();
  const sdk = new PositionWallet({
    chainId: BigInt(chainId),
    pool: POOL,
    deploymentBlock: 0,
    positions: [ETH],
    rpc,
    words: ME,
    helpers: h,
    prove: (() => {
      throw new Error("unused");
    }) as never,
    state: state ?? emptyPositionWalletState(BigInt(chainId), POOL),
    pollMilliseconds: 1,
    save: async () => {},
  });
  vi.spyOn(sdk.history, "sync").mockImplementation(
    async () => new PoolView({ number: NOW, hash: hex(NOW), timestamp: NOW }, [...logs]),
  );
  /** What the wallet asks its prover to authorize. */
  const authorized: TransactWitness[] = [];
  Object.assign(sdk, {
    proveTransact: async (witness: TransactWitness) => {
      authorized.push(witness);
      throw new Error("proof stubbed");
    },
  });
  return { wallet: new SealAccountWallet(sdk, rpc), authorized, sdk };
}
const stubbed = (error: Error) => {
  if (error.message !== "proof stubbed") throw error;
};

const registered: PoolEvent = {
  event: "PositionRegistered", positionId: ETH.id, token: ETH.token, mode: 0, index: 0, block: 1, tx: hex(1),
};

/** A payment link of 0.5 ETH (the app's cap) someone sent, in the pool under a committed root. */
function link(chainId: number) {
  const linkSk = [1, 2, 3, 4, 5, 6, 7, 8];
  const pending = {
    recipientPk: spendingKeyPk(linkSk),
    refundPk: h.accountPk(THEM),
    rho: [7, 6, 5, 4, 3, 2, 1],
  };
  const shares = (ONE / 2n).toString();
  const cm = h
    .noteCommitment(ETH.id, shares, h.pendPre(pending.recipientPk, pending.refundPk, pending.rho))
    .toLowerCase();
  const file: PositionPaymentFile = {
    format: "seal-payment", stack: "hash-based", chainId, pool: POOL, kind: "link",
    position: ETH.id, shares, commitment: cm, pending, linkSk,
  };
  const other = hex(0x1234);
  const logs: PoolEvent[] = [
    registered,
    { event: "Transact", nf: [hex(0x90), hex(0x91)], cm: [cm, other, hex(0x1235)], firstIndex: 0, memoHash: hex(0), hint: hex(0), index: 1, block: 1, tx: hex(2) },
    { event: "RootCommitted", root: treeRoot(h, [cm, other, hex(0x1235)]), leaves: 3, index: 2, block: 1, tx: hex(3) },
  ];
  return { file, cm: BigInt(cm), logs };
}

/** Base's gas price oracle: L1 data at about today's price per byte, no operator fee. */
const oracle = new Interface([
  "function getL1FeeUpperBound(uint256) view returns (uint256)",
  "function getOperatorFee(uint256) view returns (uint256)",
]);
beforeEach(() => {
  vi.mocked(accountRpc).mockReturnValue({
    getFeeData: async () => ({ maxPriorityFeePerGas: 1n }),
    // Ten blocks that each paid a one-wei median tip.
    send: async (method: string) => {
      if (method === "eth_feeHistory")
        return {
          oldestBlock: "0x18",
          reward: Array.from({ length: 10 }, () => ["0x1"]),
          gasUsedRatio: Array.from({ length: 10 }, () => 0.5),
          baseFeePerGas: Array.from({ length: 11 }, () => "0x8"),
        };
      throw new Error(`unexpected ${method}`);
    },
    call: async ({ data }: { data: string }) => {
      const read = oracle.parseTransaction({ data })!;
      const fee = read.name === "getL1FeeUpperBound" ? read.args[0] * 5_703_000n : 0n;
      return oracle.encodeFunctionResult(read.name, [fee]);
    },
  } as never);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** `claimPendingLink` (PositionApp.tsx): quote, claim. */
async function claimAsTheAppDoes(chainId: number, fee: bigint) {
  const { fundsRelay } = await import("./seal-wallet");
  hostileRelayer(chainId, () => fee);
  const { file, cm, logs } = link(chainId);
  const { wallet, authorized } = openWallet(chainId, logs);
  await wallet.importPayment(file);
  try {
    const relay = await fundsRelay(configOf(chainId), "transfer", file.position, BigInt(NOW));
    await wallet.claim(undefined, cm, relay).catch(stubbed);
  } finally {
    // Whatever happens, nothing but an allowed fee reaches the prover.
    for (const witness of authorized) expect(BigInt(witness.feeShares!)).toBe(fee);
  }
  return authorized;
}

it.each([8453, 1])(
  "chain %i: claiming a 0.5 ETH link refuses a 0.499 ETH relay fee before anything is proved",
  async (chainId) => {
    await expect(claimAsTheAppDoes(chainId, (499n * ONE) / 1000n)).rejects.toThrow(exceeds);
  },
);

it("Base: a claim fee within the wallet's limit is proved as quoted", async () => {
  // About 4 gwei: Base's L1 data fee for one relayed transaction is well above it.
  const [witness] = await claimAsTheAppDoes(8453, 4n * 10n ** 9n);
  expect(BigInt(witness.feeShares!)).toBe(4n * 10n ** 9n);
  expect(witness.relayer!.toLowerCase()).toBe(relayer);
});

it("prices a link's claim with the inline commit only while no committed root holds it", async () => {
  const { file, cm, logs } = link(8453);
  const { wallet } = openWallet(8453, logs);
  expect(wallet.commitmentCommitsRoot(cm)).toBe(true);
  await wallet.sync();
  expect(wallet.commitmentCommitsRoot(cm)).toBe(false);
  // Not in the synced pool yet: newer than every committed root.
  expect(wallet.commitmentCommitsRoot(BigInt(file.commitment) + 1n)).toBe(true);
});

/** `reclaimPayment`: quote, then reclaim 250 ETH the recipient never claimed, eight days old. */
async function reclaimAsTheAppDoes(chainId: number, fee: bigint) {
  const { fundsRelay } = await import("./seal-wallet");
  hostileRelayer(chainId, () => fee);
  const pending = {
    recipientPk: h.accountPk(THEM),
    refundPk: h.accountPk(ME),
    rho: [7, 6, 5, 4, 3, 2, 1],
  };
  const shares = (250n * ONE).toString();
  const cm = h
    .noteCommitment(ETH.id, shares, h.pendPre(pending.recipientPk, pending.refundPk, pending.rho))
    .toLowerCase();
  const others = [hex(0x1234), hex(0x1235)];
  const logs: PoolEvent[] = [
    registered,
    { event: "Transact", nf: [hex(0x90), hex(0x91)], cm: [others[0], cm, others[1]], firstIndex: 0, memoHash: hex(0), hint: hex(0), index: 1, block: 1, tx: hex(2) },
    { event: "RootCommitted", root: treeRoot(h, [others[0], cm, others[1]]), leaves: 3, index: 2, block: 1, tx: hex(3) },
  ];
  const state = emptyPositionWalletState(BigInt(chainId), POOL);
  state.sent.push({ kind: "pending", position: ETH.id, shares, cm, pending } as never);
  const { wallet, authorized, sdk } = openWallet(chainId, logs, state);
  (sdk as unknown as { pool: unknown }).pool = {
    rootTime: async () => BigInt(NOW - 8 * 86_400),
  };
  const relay = await fundsRelay(configOf(chainId), "transfer", ETH.id, BigInt(NOW));
  await wallet.reclaim(undefined, BigInt(cm), relay).catch(stubbed);
  return authorized;
}

it.each([8453, 1])(
  "chain %i: taking back an unclaimed 250 ETH payment refuses a 249 ETH relay fee",
  async (chainId) => {
    await expect(reclaimAsTheAppDoes(chainId, 249n * ONE)).rejects.toThrow(exceeds);
  },
);

/** The account holds 10 ETH under a committed root and a newer 10 ETH that none holds yet. */
function twoNotes(chainId: number) {
  const deposits = [0, 1].map(() => h.depositNote(ME, BigInt(chainId), POOL));
  const shares = (10n * ONE).toString();
  const cms = deposits.map((d) => h.noteCommitment(ETH.id, shares, d.pre!).toLowerCase());
  const row = (i: number): PoolEvent => ({
    event: "Deposit", positionId: ETH.id, cm: cms[i], leaf: i, amount: shares, shares, hint: deposits[i].depositHint!, index: 1 + 2 * i, block: 1 + i, tx: hex(10 + i),
  });
  const logs: PoolEvent[] = [
    registered,
    row(0),
    { event: "RootCommitted", root: treeRoot(h, [cms[0]]), leaves: 1, index: 2, block: 1, tx: hex(3) },
    row(1),
  ];
  return { logs, current: treeRoot(h, cms) };
}

/**
 * A payment of 10 ETH: the older note holds exactly it, so a quote for the amount alone needs no
 * new root; with any fee on top the newer note is needed too, which no committed root holds.
 * `review` makes the quote the review shows from the first one.
 */
async function sendAsTheAppDoes(
  chainId: number,
  first: bigint,
  replacement: bigint,
  review: (quoted: PositionActionRelay, wallet: SealAccountWallet) => Promise<PositionActionRelay>,
) {
  const { fundsRelay } = await import("./seal-wallet");
  const asked = hostileRelayer(chainId, (newRoot) => (newRoot ? replacement : first));
  const { logs, current } = twoNotes(chainId);
  const { wallet, authorized, sdk } = openWallet(chainId, logs);
  // The pool answers with the root and size of exactly these two leaves.
  (sdk as unknown as { pool: unknown }).pool = {
    currentRoot: async () => current,
    nextIndex: async () => 2n,
  };
  await wallet.sync();
  const quoted = await fundsRelay(configOf(chainId), "transfer", ETH.id, BigInt(NOW));
  const relay = await review(quoted, wallet);
  const reviewed = relay.fee!.shares;
  const sent = wallet.directSend(undefined, ETH.id, 10n * ONE, to, relay).catch(stubbed);
  return {
    sent,
    reviewed,
    fees: () => authorized.map((w) => BigInt(w.feeShares!)),
    asked: () => asked.map((q) => q.newRoot),
  };
}
/** `newRootRelay` before this fix: the amount alone decided the quote. */
const byAmount = async (quoted: PositionActionRelay, wallet: SealAccountWallet) =>
  !quoted.newRoot && wallet.commitsRoot(ETH.id, 10n * ONE) ? quoted.requote!(true) : quoted;

it.each([8453, 1])(
  "chain %i: a payment reviewed at one fee is never proved with a 10 ETH replacement",
  async (chainId) => {
    const out = await sendAsTheAppDoes(chainId, 1n, 10n * ONE, byAmount);
    expect(out.reviewed).toBe(1n);
    await expect(out.sent).rejects.toThrow();
    expect(out.asked()).toEqual([false, true]);
    expect(out.fees()).toEqual([]);
  },
);

it.each([8453, 1])(
  "chain %i: a replacement within the wallet's limit but above the reviewed fee is refused",
  async (chainId) => {
    const out = await sendAsTheAppDoes(chainId, 1n, 2n, byAmount);
    const refused = await out.sent.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(RelayFeeRoseError);
    expect(sealErrorText(refused)).toBe(
      "The relay fee rose after you reviewed it, so this step was not sent. Review again to see the new fee.",
    );
    expect(out.fees()).toEqual([]);
  },
);

it.each([8453, 1])(
  "chain %i: the review prices the inline commit the payment's notes need, so the fee proved is the one shown",
  async (chainId) => {
    const out = await sendAsTheAppDoes(
      chainId,
      1n,
      2n,
      // The payment review (PositionApp.tsx): what the notes pay, its fee included.
      async (quoted, wallet) =>
        (await rootPricedRelay(
          quoted,
          (fee) => 10n * ONE + fee,
          (debit) => wallet.commitsRoot(ETH.id, debit),
        ))!,
    );
    expect(out.reviewed).toBe(2n);
    await out.sent;
    // Asked again once, while the review was prepared; never after it.
    expect(out.asked()).toEqual([false, true]);
    expect(out.fees()).toEqual([2n]);
  },
);
