/**
 * #383(d) without the team's relayer: a payment the funding wallet sends still goes out when the
 * relayer's memo store can't be reached, marked undelivered so its receipt says to send the file;
 * once the store is reachable again its message is published.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { JsonRpcProvider, toBeHex } from "ethers";
import {
  PoolView,
  PositionWallet,
  emptyPositionWalletState,
  encodeSealAddress,
  memoHash,
  wordKeys,
  type PoolEvent,
  type TransactResult,
  type TransactWitness,
} from "@seal-pool/sdk/stark";
import {
  loadNodeProver,
  treeRoot,
} from "../../../seal-pool/packages/sdk/src/stark/testProver";
import deployment from "../test-support/fork-deployment";
import { memoStoreFor, memoUndelivered, walletMemoStore } from "./seal-wallet";
import { walletPaymentUndelivered } from "./payment-delivery";

const h = await loadNodeProver();
const ME = `${"abandon ".repeat(23)}art`;
const THEM = `${"zoo ".repeat(23)}vote`;
const CHAIN = BigInt(deployment.chainId);
const POOL = deployment.sealPool!.pool;
const hex = (n: number) => toBeHex(n, 32);
const USDC = {
  id: hex(0x11),
  token: toBeHex(0x11, 20),
  mode: "idle",
  symbol: "USDC",
  decimals: 6,
} as const;
const TX = hex(0x600);
const to = encodeSealAddress({
  pk: h.accountPk(THEM),
  viewingKey: wordKeys(THEM).viewing.publicKey,
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** The relayer: down until `up`; it keeps the memos it is given while `storing`. */
function relayer(url: string) {
  const state = { up: false, storing: true, puts: [] as string[] };
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const target = String(input);
    if (!state.up || !target.startsWith(url))
      throw new TypeError("Failed to fetch");
    if (target.endsWith("/relay/info"))
      return Response.json({
        stack: "hash-based",
        chainId: String(deployment.chainId),
        pool: POOL,
      });
    if (init?.method === "PUT") {
      if (!state.storing) return new Response(null, { status: 503 });
      state.puts.push(target.split("/").at(-1)!);
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 404 });
  });
  return state;
}

/** A wallet of this account holding one 100-share deposit, that sends from its funding wallet. */
function wallet(config: typeof deployment) {
  const deposit = h.depositNote(ME, CHAIN, POOL);
  const deposited = h.noteCommitment(USDC.id, "100", deposit.pre!);
  const ROOT = treeRoot(h, [deposited]);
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
      cm: deposited,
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
      root: ROOT,
      leaves: 1,
      index: 2,
      block: 1,
      tx: hex(3),
    },
  ];
  const rpc = new JsonRpcProvider("http://127.0.0.1:1");
  rpc.destroy();
  const sdk = new PositionWallet({
    chainId: CHAIN,
    pool: POOL,
    deploymentBlock: 0,
    positions: [USDC],
    rpc,
    words: ME,
    helpers: h,
    prove: (() => {
      throw new Error("unused");
    }) as never,
    state: emptyPositionWalletState(CHAIN, POOL),
    pollMilliseconds: 1,
    memos: walletMemoStore(config),
    save: async () => {},
  });
  vi.spyOn(sdk.history, "sync").mockImplementation(
    async () =>
      new PoolView({ number: 10, hash: hex(10), timestamp: 1_000 }, [...logs]),
  );
  let proof: TransactResult | undefined;
  const prove = async (witness: TransactWitness) => {
    const nf = sdk
      .notes(await sdk.sync())
      .find((n) => n.index === witness.inIndex[0])!.nf;
    const shares = witness.toShares!;
    const opening = {
      recipientPk: witness.toPendingPk!,
      refundPk: sdk.pk,
      rho: h.noteSecret(ME, CHAIN, POOL, "payment.rho", nf, 0),
    };
    const pre = h.pendPre(opening.recipientPk, opening.refundPk, opening.rho);
    const cm = h.noteCommitment(USDC.id, shares, pre);
    proof = {
      method: "transact",
      root: ROOT,
      nf: [nf, hex(0x700)],
      cm: [cm, hex(0x701), hex(0x702)],
      expiry: witness.expiry,
      calldata: "0x",
      hint: hex(0),
      paymentNote: { ...opening, position: USDC.id, shares, cm },
    } as unknown as TransactResult;
    return { result: proof, ms: 1 };
  };
  Object.assign(sdk, { proveTransact: prove });
  // The funding wallet signs; its transaction lands with the payment's memo hash.
  const signer = {
    sendTransaction: vi.fn(async () => ({
      hash: TX,
      wait: async () => {
        logs.push({
          event: "Transact",
          nf: proof!.nf,
          cm: proof!.cm,
          firstIndex: 1,
          memoHash: memoHash(sdk.state.sent[0].memo!),
          hint: hex(0),
          index: 3,
          block: 2,
          tx: TX,
        });
        return { hash: TX, status: 1 };
      },
    })),
  };
  return { sdk, signer };
}

describe("a payment the funding wallet sends", () => {
  it("still goes out when the memo store can't be reached, marked undelivered", async () => {
    const config = { ...deployment, relayerUrl: "https://down.example.test" };
    const relay = relayer(config.relayerUrl);
    const { sdk, signer } = wallet(config);
    const sent = await sdk.transfer(signer as never, USDC.id, 40n, to);
    // Before: "The relayer's message store can't be reached", and nothing was sent.
    expect(signer.sendTransaction).toHaveBeenCalledOnce();
    expect(sent.transactionHash).toBe(TX);
    expect(relay.puts).toEqual([]);
    const memo = sent.file.memo!;
    expect(memo).toMatch(/^0x/);
    expect(memoUndelivered(memo)).toBe(true);
    // Still down after it landed: its receipt says to send the payment file (UNDELIVERED).
    await expect(
      walletPaymentUndelivered(
        () => memoStoreFor(config),
        memo,
        memoUndelivered,
      ),
    ).resolves.toBe(true);
    // Back before the receipt: the message is published then.
    relay.up = true;
    await expect(
      walletPaymentUndelivered(
        () => memoStoreFor(config),
        memo,
        memoUndelivered,
      ),
    ).resolves.toBe(false);
    expect(relay.puts).toEqual([memoHash(memo).toLowerCase()]);
  });

  it("publishes its memo once the store is reachable again", async () => {
    const config = { ...deployment, relayerUrl: "https://back.example.test" };
    const relay = relayer(config.relayerUrl);
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const { sdk, signer } = wallet(config);
    // The relayer was down when the wallet read the store first.
    await expect(sdk.options.memos!.get(hex(0x11))).rejects.toThrow(
      "message store can’t be reached",
    );
    relay.up = true;
    now += 15_000;
    const sent = await sdk.transfer(signer as never, USDC.id, 40n, to);
    const memo = sent.file.memo!;
    expect(relay.puts).toEqual([memoHash(memo).toLowerCase()]);
    expect(memoUndelivered(memo)).toBe(false);
    expect(signer.sendTransaction).toHaveBeenCalledOnce();
    await expect(
      walletPaymentUndelivered(
        () => memoStoreFor(config),
        memo,
        memoUndelivered,
      ),
    ).resolves.toBe(false);
  });

  it("still goes out when the relayer answers but doesn't store its message", async () => {
    const config = {
      ...deployment,
      relayerUrl: "https://refusing.example.test",
    };
    const relay = relayer(config.relayerUrl);
    relay.up = true;
    // The wallet found the store while the relayer was up.
    await expect(memoStoreFor(config)).resolves.toBeDefined();
    relay.storing = false;
    const { sdk, signer } = wallet(config);
    const sent = await sdk.transfer(signer as never, USDC.id, 40n, to);
    expect(signer.sendTransaction).toHaveBeenCalledOnce();
    const memo = sent.file.memo!;
    expect(relay.puts).toEqual([]);
    expect(memoUndelivered(memo)).toBe(true);
    await expect(
      walletPaymentUndelivered(
        () => memoStoreFor(config),
        memo,
        memoUndelivered,
      ),
    ).resolves.toBe(true);
  });
});
