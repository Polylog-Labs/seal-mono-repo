// A payment to another key is saved before it is submitted: the words can't rebuild the opening that
// reclaims it, and the page can close, or a read fail, at any point after the relayer has it.
import { describe, expect, it, vi } from "vitest";
import { JsonRpcProvider, toBeHex } from "ethers";
import { encodeSealAddress } from "./address.js";
import { PoolView, type PoolEvent } from "./history.js";
import { SENT_GRACE_SECONDS } from "./inFlight.js";
import { spendingKeyPk } from "./poseidon1.js";
import { memoHash, wordKeys } from "./memo.js";
import { RelayerError, type PositionActionRelay } from "./relay.js";
import { loadNodeProver, treeRoot } from "./testProver.js";
import {
  PositionWallet,
  emptyPositionWalletState,
  type PositionWalletState,
} from "./wallet.js";
import type { TransactResult, TransactWitness } from "./types.js";

const h = await loadNodeProver();
const ME = "abandon ".repeat(23) + "art";
const THEM = "zoo ".repeat(23) + "vote";
const CHAIN = 11155111n;
const POOL = "0x00000000000000000000000000000000000000a1";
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

/** An account holding one 100-share deposit; proving is faked, every commitment is real. */
function account() {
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
  const chain = { time: 1_000, failReads: 0 };
  let saved: PositionWalletState | undefined;
  const open = (state: PositionWalletState) => {
    const rpc = new JsonRpcProvider("http://127.0.0.1:1");
    rpc.destroy();
    const wallet = new PositionWallet({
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
      state,
      pollMilliseconds: 1,
      save: async (next) => {
        saved = structuredClone(next);
      },
    });
    vi.spyOn(wallet.history, "sync").mockImplementation(async () => {
      if (chain.failReads-- > 0) throw new Error("503 Service Unavailable");
      return new PoolView(
        { number: chain.time, hash: hex(chain.time), timestamp: chain.time },
        [...logs],
      );
    });
    const prove = async (witness: TransactWitness) => {
      const nf = wallet
        .notes(await wallet.sync())
        .find((n) => n.index === witness.inIndex[0])!.nf;
      const shares = witness.toShares!;
      const linkSk = [1, 2, 3, 4, 5, 6, 7, 8];
      const opening = {
        recipientPk:
          witness.toPendingPk ??
          (witness.toLink ? spendingKeyPk(linkSk) : h.accountPk(THEM)),
        refundPk: wallet.pk,
        rho: witness.toPendingPk
          ? h.noteSecret(ME, CHAIN, POOL, "payment.rho", nf, 0)
          : [7, 6, 5, 4, 3, 2, 1],
        sk: linkSk,
      };
      const pre =
        witness.toPre ??
        h.pendPre(opening.recipientPk, opening.refundPk, opening.rho);
      const cm = h.noteCommitment(USDC.id, shares, pre);
      const note = { ...opening, position: USDC.id, shares, cm };
      const result = {
        method: "transact",
        root: ROOT,
        nf: [nf, hex(0x700)],
        cm: [cm, hex(0x701), hex(0x702)],
        expiry: witness.expiry,
        calldata: "0x",
        hint: hex(0),
        ...(witness.toPendingPk ? { paymentNote: note } : {}),
        ...(witness.toLink ? { linkNote: note } : {}),
      };
      return { result: result as unknown as TransactResult, ms: 1 };
    };
    Object.assign(wallet, { proveTransact: prove, proveBatch: prove });
    return wallet;
  };
  const land = (proof: TransactResult, memo: string) =>
    void logs.push({
      event: "Transact",
      nf: proof.nf,
      cm: proof.cm,
      firstIndex: 1,
      memoHash: memoHash(memo),
      hint: hex(0),
      index: 3,
      block: 2,
      tx: TX,
    });
  const relay = (
    submit: (proof: TransactResult, memo: string) => void,
  ): PositionActionRelay => ({
    executor: toBeHex(0xb2, 20),
    deadline: 5_000n,
    feePosition: USDC.id,
    submit: async (_operation, proof, memo) => {
      submit(proof as TransactResult, memo);
      return { transactionHash: TX };
    },
  });
  return {
    chain,
    open,
    land,
    relay,
    wallet: open(emptyPositionWalletState(CHAIN, POOL)),
    saved: () => structuredClone(saved!),
  };
}

describe("a payment's sender record", () => {
  it.each(["pending", "link", "direct"] as const)(
    "is in the saved account when a %s payment is submitted",
    async (kind) => {
      const { wallet, relay, land, open, saved } = account();
      let atSubmission: PositionWalletState | undefined;
      const submit = relay((proof, memo) => {
        atSubmission = saved();
        land(proof, memo);
      });
      const out =
        kind === "direct"
          ? await wallet.directSend(undefined, USDC.id, 40n, to, submit)
          : await wallet.transfer(
              undefined,
              USDC.id,
              40n,
              kind === "link" ? "link" : to,
              submit,
            );
      expect(atSubmission!.sent).toMatchObject([
        { kind, cm: out.commitment, shares: "40" },
      ]);
      expect(wallet.state.sent).toEqual([{ ...atSubmission!.sent[0], tx: TX }]);
      expect(out.file.commitment).toBe(out.commitment);

      // The page closed right after the submission: what was saved then is all there is.
      const reopened = open(atSubmission!);
      const view = await reopened.sync();
      expect(reopened.state.sent).toEqual(wallet.state.sent);
      if (kind !== "direct")
        expect(
          reopened.notes(view).find((n) => n.cm === out.commitment),
        ).toBeDefined();
    },
  );

  it("survives a failed read after the submission", async () => {
    const { wallet, relay, land, chain } = account();
    const submit = relay((proof, memo) => {
      land(proof, memo);
      chain.failReads = 1;
    });
    await expect(
      wallet.transfer(undefined, USDC.id, 40n, to, submit),
    ).rejects.toThrow("503");
    await wallet.sync();
    expect(wallet.state.sent).toMatchObject([{ kind: "pending", tx: TX }]);
    expect(await wallet.payments()).toMatchObject([{ direction: "outgoing" }]);
  });

  it.each(["pending", "link"] as const)(
    "recovers a %s payment from an older saved request before it is discarded",
    async (kind) => {
      const { wallet, relay, land, open, saved } = account();
      let before: PositionWalletState | undefined;
      const out = await wallet.transfer(
        undefined,
        USDC.id,
        40n,
        kind === "link" ? "link" : to,
        relay((proof, memo) => {
          before = saved();
          land(proof, memo);
        }),
      );
      // An older client persisted the request but did not yet have a sender record.
      const reopened = open({ ...before!, sent: [] });
      await reopened.sync();
      expect(saved().sent).toEqual(wallet.state.sent);
      expect(await reopened.exportPayment(out.commitment)).toEqual(out.file);
      expect(reopened.state.sent).toHaveLength(1);
    },
  );

  it("ignores incomplete requests and openings that do not reproduce the mined payment", async () => {
    const { wallet, relay, land, open, saved } = account();
    let before: PositionWalletState | undefined;
    await wallet.transfer(
      undefined,
      USDC.id,
      40n,
      to,
      relay((proof, memo) => {
        before = saved();
        land(proof, memo);
      }),
    );
    const missing = structuredClone(before!);
    missing.inFlight[0].commitments = [];
    const mismatch = structuredClone(before!);
    const proof = mismatch.inFlight[0].request!.proof as TransactResult;
    proof.paymentNote!.shares = "41";
    for (const state of [missing, mismatch]) {
      const reopened = open({ ...state, sent: [] });
      await reopened.sync();
      expect(reopened.state.sent).toEqual([]);
    }
  });

  it("keeps the mined hash when the relay reported a different transaction", async () => {
    const { wallet, relay, land, saved } = account();
    const submit = relay(land);
    const send = submit.submit;
    submit.submit = async (...args) => {
      await send(...args);
      return { transactionHash: hex(0x777) };
    };
    await wallet.transfer(undefined, USDC.id, 40n, to, submit);
    expect(saved().sent[0].tx).toBe(TX);
  });

  it("does not submit or leave a sent payment if the first save fails", async () => {
    const { wallet, relay } = account();
    await wallet.sync();
    vi.spyOn(wallet.options, "save").mockRejectedValueOnce(
      new Error("disk full"),
    );
    const submit = vi.fn();
    await expect(
      wallet.transfer(undefined, USDC.id, 40n, to, relay(submit)),
    ).rejects.toThrow("disk full");
    expect(submit).not.toHaveBeenCalled();
    expect(wallet.state.sent).toEqual([]);
    expect(wallet.inFlight()).toEqual([]);
  });

  it.each([
    new RelayerError(422, "invalid_intent"),
    new RelayerError(422, "simulation_failed"),
    new RelayerError(422, "simulation_failed", "UnknownRoot"),
    new Error("connection lost"),
  ])(
    "survives a relayer that fails with %s, then settles it",
    async (error) => {
      const { wallet, relay, land, saved } = account();
      let settle = () => {};
      const submit = relay((proof, memo) => {
        settle = () => land(proof, memo);
        throw error;
      });
      await expect(
        wallet.transfer(undefined, USDC.id, 40n, to, submit),
      ).rejects.toThrow(error);
      expect(saved().sent).toHaveLength(1);
      // Its notes stay held, so paying again can't pay twice.
      await expect(
        wallet.transfer(undefined, USDC.id, 40n, to, relay(land)),
      ).rejects.toThrow();

      settle();
      await wallet.sync();
      expect(saved().sent).toMatchObject([{ kind: "pending", tx: TX }]);
      expect(await wallet.payments()).toMatchObject([
        { direction: "outgoing" },
      ]);
    },
  );

  it("outlives its deadline by a day, in case the RPC missed the log", async () => {
    const { wallet, relay, land, chain, saved } = account();
    let settle = () => {};
    const submit = relay((proof, memo) => {
      settle = () => land(proof, memo);
      chain.time = 6_000;
    });
    await expect(
      wallet.transfer(undefined, USDC.id, 40n, to, submit),
    ).rejects.toThrow("expired");
    expect(saved().sent).toHaveLength(1);

    settle();
    await wallet.sync();
    expect(wallet.inFlight()[0].state).toBe("mined");
    expect(saved().sent).toMatchObject([{ kind: "pending", tx: TX }]);
  });

  it("is dropped a day after the action expired without landing", async () => {
    const { wallet, relay, chain, saved } = account();
    const submit = relay(() => {
      chain.time = 6_000;
    });
    await expect(
      wallet.transfer(undefined, USDC.id, 40n, to, submit),
    ).rejects.toThrow("expired");
    chain.time = 5_000 + Number(SENT_GRACE_SECONDS);
    await wallet.sync();
    expect(saved().sent).toHaveLength(1);
    chain.time++;
    await wallet.sync();
    expect(saved().sent).toEqual([]);
  });

  it("is dropped when the funding wallet refuses, and kept while it might have sent", async () => {
    const { wallet } = account();
    const signer = (error: unknown) =>
      ({ sendTransaction: () => Promise.reject(error) }) as never;
    const refused = Object.assign(new Error("rejected"), {
      code: "ACTION_REJECTED",
    });
    await expect(
      wallet.transfer(signer(refused), USDC.id, 40n, to),
    ).rejects.toThrow("rejected");
    expect(wallet.state.sent).toEqual([]);
    const again = account().wallet;
    await expect(
      again.transfer(signer(new Error("lost contact")), USDC.id, 40n, to),
    ).rejects.toThrow("lost contact");
    expect(again.state.sent).toHaveLength(1);
  });
});

it("a link whose key was altered doesn't shut out the genuine one", async () => {
  const { wallet, relay, land } = account();
  const { file } = await wallet.transfer(
    undefined,
    USDC.id,
    40n,
    "link",
    relay(land),
  );
  const { wallet: holder } = account();
  // Only a key of the note's recipient key opens it (#383).
  await expect(
    holder.importPayment({ ...file, linkSk: [8, 7, 6, 5, 4, 3, 2, 1] }),
  ).rejects.toThrow("The link's key doesn't open its payment");
  expect(holder.state.notes).toEqual([]);
  await holder.importPayment(file);
  expect(holder.state.notes.map((n) => n.sk)).toEqual([file.linkSk]);
});
