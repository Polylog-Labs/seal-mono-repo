// Spend tracking on both routes. A wallet broadcasts a direct transaction. A batch
// slot waits for the relayer or is sent directly over the same notes.
import { describe, expect, it, vi } from "vitest";
import { JsonRpcProvider, VoidSigner, getAddress } from "ethers";
import { PoolView, type PoolEvent } from "./history.js";
import type { PositionActionRelay, RelayStatus } from "./relay.js";
import { BATCH_TAG } from "./relayEnvelope.js";
import {
  BATCHABLE_OPERATIONS,
  PositionWallet,
  emptyPositionWalletState,
  isBatchable,
  type HeldNote,
  type PositionWalletState,
} from "./wallet.js";
import {
  inFlightOwnNotes,
  mergeInFlight,
  reconcileInFlightRecords,
  reservedByInFlight,
} from "./inFlight.js";
import { loadNodeProver } from "./testProver.js";

const h = await loadNodeProver();

const WORDS = `${"abandon ".repeat(23)}art`;
const CHAIN = 11155111n;
const POOL = "0x00000000000000000000000000000000000000a1";
const RELAYER = "0x00000000000000000000000000000000000000b2";
const RECIPIENT = "0x00000000000000000000000000000000000000c3";
const USDC = {
  id: "0x0000000000000000000000000000000000000000000000000000000000000011",
  token: "0x0000000000000000000000000000000000000011",
  mode: 0,
  symbol: "USDC",
  decimals: 6,
} as const;
const hex = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;

/** A pool of `leaves` deposits, all under one committed root. */
const pool = (leaves: number) =>
  new PoolView({ number: 7, hash: "0x07", timestamp: 1_000 }, [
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
      root: hex(1),
      leaves,
      block: 2,
      index: 0,
      tx: "0x",
    },
  ]);

const note = (index: number, shares: bigint) =>
  ({
    index,
    shares,
    position: USDC.id,
    nf: hex(0xf000 + index),
    cm: hex(0x1000 + index),
    file: {},
    spent: false,
    kind: "note",
    source: "words",
  }) as unknown as HeldNote;

/** A prover that answers a slot or a direct proof of the witness it gets. */
const prover = () =>
  vi.fn(async (kind: string, witness: { fee?: string }) => ({
    result: {
      method: kind === "batch" ? "batch" : "transact",
      root: hex(1),
      nf: [hex(0xf000 + 61), hex(0xe000)],
      cm: [hex(0xa000), hex(0xa100), hex(0xa200)],
      relayer: RELAYER,
      recipient: RECIPIENT,
      fee: witness.fee ?? "0",
      actionHash: kind === "batch" ? BATCH_TAG : hex(0),
      memoHash: hex(0),
      hint: hex(0),
      expiry: 2000,
      publicValues: [],
      proof: "0x01",
      ...(kind === "batch" ? {} : { calldata: "0x02" }),
    },
    ms: 1,
  }));

function wallet(prove = prover()) {
  const view = pool(64);
  const saved: PositionWalletState[] = [];
  const w = new PositionWallet({
    chainId: CHAIN,
    pool: POOL,
    deploymentBlock: 0,
    positions: [USDC as never],
    rpc: new JsonRpcProvider("http://127.0.0.1:1"),
    words: WORDS,
    helpers: h as never,
    prove: prove as never,
    proofsVerifiedByProver: true,
    state: emptyPositionWalletState(CHAIN, POOL),
    save: async (state) => void saved.push(state),
    pollMilliseconds: 1,
  });
  w.sync = async () => view;
  const internals = w as unknown as {
    pool: unknown;
    spendable(): HeldNote[];
    notes(): HeldNote[];
    landed(): Promise<PoolView>;
    state: { inFlight: { released?: true; nullifiers: string[] }[] };
  };
  internals.pool = {
    previewRedeem: async (_: bigint, shares: bigint) => shares,
    currentRoot: async () => hex(1),
    nextIndex: async () => 64n,
  };
  internals.spendable = () => [note(61, 100n)];
  internals.notes = () => [note(61, 100n)];
  internals.landed = async () => view;
  return { w, internals, prove, saved };
}

const relayOf = (
  route: "batch" | "direct",
  publicFee: bigint,
  submit = vi.fn(
    async (): Promise<{ status?: RelayStatus; transactionHash?: string }> =>
      route === "batch"
        ? { status: { state: "queued" } }
        : { transactionHash: "0xd1" },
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

describe("wallet-paid withdrawals", () => {
  const hash = hex(0xba);
  const replacement = hex(0xbb);
  const input = hex(0x1000 + 61);
  type Tx = {
    hash: string;
    wait(): Promise<{ status: number; hash: string } | null>;
  };
  const withdraw = (w: PositionWallet, sendTransaction: () => Promise<Tx>) => {
    const signer = Object.assign(new VoidSigner(RECIPIENT), {
      sendTransaction,
    });
    return w.withdraw(signer, USDC.id, 40n, RECIPIENT, 0n);
  };

  it("saves the broadcast before waiting, even if the RPC never returns a receipt", async () => {
    const { w, saved } = wallet();
    const disconnected = new Error("RPC disconnected");
    let beforeReceipt: PositionWalletState | undefined;
    const wait = vi.fn(async () => {
      beforeReceipt = saved.at(-1);
      throw disconnected;
    });
    await expect(withdraw(w, async () => ({ hash, wait }))).rejects.toBe(
      disconnected,
    );
    expect(wait).toHaveBeenCalledOnce();
    const pending = saved.at(-1)!.inFlight;
    expect(reservedByInFlight(pending, 1_999n)).toEqual(
      new Set([input, ...pending[0].nullifiers]),
    );
    expect(beforeReceipt?.inFlight[0]).toMatchObject({
      state: "broadcast",
      transactionHash: hash,
      notes: [input],
    });
    expect(pending[0].transactionHash).toBe(hash);
    expect(w.inFlight()[0].notes).toEqual([input]);
  });

  it("keeps the transaction hash reported by the signer after a send error", async () => {
    const { w, saved } = wallet();
    const error = { info: { sendTransactionHash: hash } };
    await expect(
      withdraw(w, async () => {
        throw error;
      }),
    ).rejects.toBe(error);
    expect(saved.at(-1)?.inFlight[0]).toMatchObject({
      transactionHash: hash,
      state: "broadcast",
      notes: [input],
    });
  });

  it.each([
    { code: "ACTION_REJECTED" },
    { code: "INSUFFICIENT_FUNDS" },
    { code: "CALL_EXCEPTION", action: "estimateGas" },
  ])("releases the input on a wallet refusal ($code)", async (error) => {
    const { w, saved } = wallet();
    await expect(
      withdraw(w, async () => {
        throw error;
      }),
    ).rejects.toBe(error);
    expect(reservedByInFlight(saved.at(-1)!.inFlight, 1_999n).size).toBe(0);
    expect(w.inFlight()[0].transactionHash).toBeUndefined();
  });

  it("keeps an unanswered signing request through the wallet grace period", async () => {
    const { w, saved } = wallet();
    const interrupted = new Error("Request disconnected");
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    await expect(
      withdraw(w, async () => {
        throw interrupted;
      }),
    )
      .rejects.toBe(interrupted)
      .finally(() => clock.mockRestore());
    const [record] = saved.at(-1)!.inFlight;
    expect(record).toMatchObject({ state: "submitted", notes: [input] });
    expect(record.transactionHash).toBeUndefined();
    expect(record.createdAt).toBe(1_000_000);
    expect(reservedByInFlight([record], 1_600n)).toContain(input);
    expect(reservedByInFlight([record], 1_601n).size).toBe(0);
  });

  it("stops waiting after a restart but still recognizes a late confirmation", async () => {
    const { w, saved } = wallet();
    const cancelled = { code: "ACTION_REJECTED" };
    await expect(
      withdraw(w, async () => {
        throw cancelled;
      }),
    ).rejects.toBe(cancelled);
    // Reopen the snapshot taken before the signer answered.
    const submitted = saved.find((s) => s.inFlight[0]?.state === "submitted")!;
    const [record] = submitted.inFlight;
    expect(reservedByInFlight([record], 1_000n)).toContain(
      record.nullifiers[0],
    );
    const restarted = new PositionWallet({
      ...w.options,
      state: structuredClone(submitted),
    });
    await restarted.cancelInFlight(record.id);
    const [stopped] = saved.at(-1)!.inFlight;
    const relay = relayOf("direct", 0n);
    expect(restarted.inFlight()[0].view.choices).toEqual([]);
    await expect(restarted.retryInFlight(record.id, relay)).rejects.toThrow(
      /nothing left to send/,
    );
    expect(relay.submit).not.toHaveBeenCalled();
    for (const merged of [
      mergeInFlight(record, stopped),
      mergeInFlight(stopped, record),
    ]) {
      expect(reservedByInFlight([merged], 1_000n).size).toBe(0);
      expect(merged.nullifiers).toEqual(record.nullifiers);
      expect(
        reconcileInFlightRecords([merged], {
          chainTime: 2_001n,
          spent: (n) => n === record.nullifiers[0],
          spentBy: () => hash,
          inserted: (cm) => record.commitments.includes(cm),
        }),
      ).toBe(true);
      expect(merged).toMatchObject({ state: "mined", transactionHash: hash });
    }
  });

  it("holds the input on a fresh withdrawal with the same statement after a refusal", async () => {
    const { w, saved } = wallet();
    const refusal = { code: "ACTION_REJECTED" };
    await expect(
      withdraw(w, async () => {
        throw refusal;
      }),
    ).rejects.toBe(refusal);
    const [first] = saved.at(-1)!.inFlight;
    expect(reservedByInFlight([first], 1_000n).size).toBe(0);

    // The test prover emits the same nullifiers and commitments both times.
    const disconnected = new Error("Disconnected");
    await expect(
      withdraw(w, async () => ({
        hash,
        wait: async () => {
          throw disconnected;
        },
      })),
    ).rejects.toBe(disconnected);
    const records = saved.at(-1)!.inFlight;
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      id: first.id,
      state: "broadcast",
      transactionHash: hash,
      notes: [input],
    });
    for (const active of [
      records[0],
      mergeInFlight(first, records[0]),
      mergeInFlight(records[0], first),
    ]) {
      expect(active.transactionHash).toBe(hash);
      expect(reservedByInFlight([active], 1_000n)).toContain(
        first.nullifiers[0],
      );
    }
  });

  it("drops a proof refused for a stale root before signing", async () => {
    const { w, saved, prove } = wallet();
    const error = { revert: { name: "UnknownRoot" } };
    await expect(
      withdraw(w, async () => {
        throw error;
      }),
    ).rejects.toBe(error);
    expect(prove).toHaveBeenCalledOnce();
    expect(saved.at(-1)?.inFlight).toEqual([]);
  });

  it.each([
    { code: "CALL_EXCEPTION", receipt: { status: 0, hash } },
    {
      code: "TRANSACTION_REPLACED",
      cancelled: true,
      receipt: { hash: replacement, status: 1 },
    },
  ])("releases the input on a confirmed failure ($code)", async (error) => {
    const { w, saved } = wallet();
    await expect(
      withdraw(w, async () => ({
        hash,
        wait: async () => {
          throw error;
        },
      })),
    ).rejects.toBe(error);
    expect(reservedByInFlight(saved.at(-1)!.inFlight, 1_999n).size).toBe(0);
  });

  it("releases the input when wait returns a reverted receipt", async () => {
    const { w, saved } = wallet();
    await expect(
      withdraw(w, async () => ({
        hash,
        wait: async () => ({ status: 0, hash }),
      })),
    ).rejects.toThrow(/reverted/);
    expect(reservedByInFlight(saved.at(-1)!.inFlight, 1_999n).size).toBe(0);
  });

  it("keeps a missing receipt pending without treating it as a revert", async () => {
    const { w, saved } = wallet();
    await expect(
      withdraw(w, async () => ({ hash, wait: async () => null })),
    ).rejects.toThrow(/receipt/i);
    expect(saved.at(-1)?.inFlight[0]).toMatchObject({
      transactionHash: hash,
      state: "broadcast",
      notes: [input],
    });
  });

  it("holds the inputs on a receipt error without a confirmed revert", async () => {
    const { w, saved } = wallet();
    const error = { code: "CALL_EXCEPTION", receipt: null };
    await expect(
      withdraw(w, async () => ({
        hash,
        wait: async () => {
          throw error;
        },
      })),
    ).rejects.toBe(error);
    expect(saved.at(-1)?.inFlight[0]).toMatchObject({
      state: "broadcast",
      transactionHash: hash,
      notes: [input],
    });
  });

  it("returns the original hash for a confirmed withdrawal", async () => {
    const { w, saved } = wallet();
    const out = await withdraw(w, async () => ({
      hash,
      wait: async () => ({ hash, status: 1 }),
    }));
    expect(out.transactionHash).toBe(hash);
    expect(saved.at(-1)?.inFlight[0]).toMatchObject({
      transactionHash: hash,
      state: "broadcast",
    });
  });

  it("tracks a mined fee bump by its replacement hash", async () => {
    const { w, saved, prove } = wallet();
    const wait = async () => {
      throw {
        code: "TRANSACTION_REPLACED",
        cancelled: false,
        reason: "repriced",
        receipt: { hash: replacement, status: 1 },
      };
    };
    const out = await withdraw(w, async () => ({ hash, wait }));
    expect(prove).toHaveBeenCalledOnce();
    expect(out.transactionHash).toBe(replacement);
    expect(saved.at(-1)?.inFlight[0]).toMatchObject({
      transactionHash: replacement,
      state: "broadcast",
      notes: [input],
    });
  });
});

describe("batchable actions", () => {
  it("are payments, claims, refunds and withdrawals, never orders, swaps or conversions", () => {
    expect(BATCHABLE_OPERATIONS).toEqual([
      "withdraw",
      "transfer",
      "direct",
      "claim",
      "reclaim",
    ]);
    for (const op of [
      "split",
      "convert",
      "consolidate",
      "rfq",
      "intent",
    ] as const)
      expect(isBatchable(op)).toBe(false);
  });

  it("refuses an unbatchable action on a batch quote before proving", async () => {
    const { w, prove } = wallet();
    await expect(
      w.split(undefined, USDC.id, 50n, relayOf("batch", 0n)),
    ).rejects.toThrow("A split is never batched");
    expect(prove).not.toHaveBeenCalled();
  });
});

describe("a withdrawal on the batch route", () => {
  it("proves a batch slot, queues it and returns its in-flight record", async () => {
    const { w, prove } = wallet();
    const relay = relayOf("batch", 5n);
    const out = await w.withdraw(undefined, USDC.id, 40n, RECIPIENT, 0n, relay);
    expect(prove).toHaveBeenCalledTimes(1);
    expect(prove.mock.calls[0][0]).toBe("batch");
    expect(prove.mock.calls[0][1]).toMatchObject({ fee: "5", publicOut: "40" });
    expect(prove.mock.calls[0][1]).not.toHaveProperty("actionHash");
    expect(relay.submit).toHaveBeenCalledWith(
      "withdraw",
      expect.objectContaining({ method: "batch", actionHash: BATCH_TAG }),
      expect.any(String),
      undefined,
      undefined,
    );
    expect(out.transactionHash).toBeUndefined();
    expect(out.batch).toEqual({
      inFlightId: w.inFlight()[0].id,
      quoteId: "ab".repeat(32),
      deadline: 2000n,
      status: { state: "queued" },
    });
    const [record] = w.inFlight();
    expect(record).toMatchObject({
      route: "batch",
      state: "submitted",
      quoteId: "ab".repeat(32),
      resend: {
        witness: {
          publicOut: "40",
          recipient: getAddress(RECIPIENT),
          fee: "5",
        },
      },
    });
  });

  it("is sent now on the direct route over the same notes, with the direct fee", async () => {
    const { w, prove } = wallet();
    const queued = await w.withdraw(
      undefined,
      USDC.id,
      40n,
      RECIPIENT,
      0n,
      relayOf("batch", 5n),
    );
    const direct = relayOf("direct", 9n);
    const now = await w.sendNow(queued.batch!.inFlightId, direct);
    expect(prove).toHaveBeenCalledTimes(2);
    expect(prove.mock.calls[1][0]).toBe("transact");
    expect(prove.mock.calls[1][1]).toMatchObject({
      fee: "9",
      publicOut: "40",
      inIndex: [61],
    });
    expect(now.transactionHash).toBe("0xd1");
    expect(now.batch).toBeUndefined();
    await expect(
      w.sendNow(queued.batch!.inFlightId, relayOf("batch", 5n)),
    ).rejects.toThrow("Send now goes on the direct route");
  });

  describe("stopping a batch wait", () => {
    async function queuedWithdrawal() {
      const { w: sender } = wallet();
      const { batch } = await sender.withdraw(
        undefined,
        USDC.id,
        40n,
        RECIPIENT,
        0n,
        relayOf("batch", 5n),
      );
      // Reopen the queued record in a wallet with the real settlement loop.
      const w = new PositionWallet({
        ...sender.options,
        state: structuredClone(sender.options.state),
      });
      w.sync = sender.sync;
      const stop = new AbortController();
      return { w, id: batch!.inFlightId, stop, signal: stop.signal };
    }

    it("does not start an already cancelled wait", async () => {
      const { w, id, stop, signal } = await queuedWithdrawal();
      const followBatch = vi.fn(async () => ({ state: "released" }));
      stop.abort(new Error("already closed"));
      await expect(w.followBatch(id, { followBatch }, { signal })).rejects.toBe(
        signal.reason,
      );
      expect(followBatch).not.toHaveBeenCalled();
      expect(w.inFlight()[0].released).toBeFalsy();
    });

    it("keeps the note reserved if the wallet closes while syncing a release", async () => {
      const { w, id, stop, signal } = await queuedWithdrawal();
      const reason = new Error("switched account");
      const sync = vi.spyOn(w, "sync").mockImplementationOnce(async () => {
        stop.abort(reason);
        return pool(64);
      });
      const relay = { followBatch: async () => ({ state: "released" }) };
      await expect(w.followBatch(id, relay, { signal })).rejects.toBe(reason);
      expect(signal.aborted).toBe(true);
      expect(sync).toHaveBeenCalledTimes(1);
      expect(w.inFlight()[0].released).toBeFalsy();
    });

    it("stops looking for settled outputs without forgetting the broadcast", async () => {
      const { w, id, stop, signal } = await queuedWithdrawal();
      const sync = vi.spyOn(w, "sync");
      const relay = {
        followBatch: async () => ({
          state: "settled",
          transactionHash: hex(7),
        }),
      };
      vi.useFakeTimers();
      try {
        const failed = vi.fn();
        void w.followBatch(id, relay, { signal }).catch(failed);
        await vi.advanceTimersByTimeAsync(0);
        expect(sync).toHaveBeenCalledTimes(1);
        stop.abort(new Error("stopped watching"));
        await vi.advanceTimersByTimeAsync(5);
        expect(failed).toHaveBeenCalledExactlyOnceWith(signal.reason);
        expect(sync).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
        expect(w.inFlight()[0]).toMatchObject({
          state: "broadcast",
          transactionHash: hex(7),
        });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("frees its notes when the relayer drops the slot", async () => {
    const { w, internals } = wallet();
    const queued = await w.withdraw(
      undefined,
      USDC.id,
      40n,
      RECIPIENT,
      0n,
      relayOf("batch", 5n),
    );
    expect(
      reservedByInFlight(internals.state.inFlight as never, 1000n).size,
    ).toBeGreaterThan(0);
    const followBatch = vi.fn(
      async (
        _id: string,
        options?: { onStatus?: (s: RelayStatus) => void },
      ) => {
        options?.onStatus?.({ state: "aggregating" });
        return { state: "released" } as RelayStatus;
      },
    );
    const seen: string[] = [];
    const status = await w.followBatch(
      queued.batch!.inFlightId,
      { followBatch },
      {
        onStatus: (s) => seen.push(s.state),
      },
    );
    expect(status.state).toBe("released");
    expect(followBatch).toHaveBeenCalledWith(
      "ab".repeat(32),
      expect.any(Object),
    );
    expect(seen).toEqual(["aggregating"]);
    expect(w.inFlight()[0].released).toBe(true);
    expect(
      reservedByInFlight(internals.state.inFlight as never, 1000n).size,
    ).toBe(0);
  });
});

describe("batch withdrawal checks before submission", () => {
  it.each([
    ["a direct proof", { method: "transact" }, "direct proof for a batch slot"],
    ["another root", { root: hex(2) }, "root does not match its logs"],
    ["another note", { nf: [hex(3), hex(4)] }, "spends another note than planned"],
  ] as const)("refuses %s without reserving notes", async (_, patch, reason) => {
    const { w, prove } = wallet();
    const reply = await prover()("batch", { fee: "5" });
    Object.assign(reply.result, patch);
    prove.mockResolvedValueOnce(reply);
    const relay = relayOf("batch", 5n);
    await expect(
      w.withdraw(undefined, USDC.id, 40n, RECIPIENT, 0n, relay),
    ).rejects.toThrow(reason);
    expect(relay.submit).not.toHaveBeenCalled();
    expect(w.inFlight()).toEqual([]);
  });

  it("refuses a quote in another position before proving", async () => {
    const { w, prove } = wallet();
    const relay = { ...relayOf("batch", 5n), feePosition: hex(2) };
    await expect(
      w.withdraw(undefined, USDC.id, 40n, RECIPIENT, 0n, relay),
    ).rejects.toThrow("fee is quoted in another position");
    expect(prove).not.toHaveBeenCalled();
    expect(relay.submit).not.toHaveBeenCalled();
  });
});

describe("following or resending an existing withdrawal", () => {
  async function queued() {
    const ctx = wallet();
    const relay = relayOf("batch", 5n);
    const out = await ctx.w.withdraw(undefined, USDC.id, 40n, RECIPIENT, 0n, relay);
    if (!out.batch) throw new Error("Expected a queued withdrawal");
    return { ...ctx, relay, id: out.batch.inFlightId, deadline: out.batch.deadline };
  }

  it("reuses the recorded request at the deadline and records the returned transaction", async () => {
    const { w, id, deadline, relay, prove } = await queued();
    w.chainTime = deadline;
    const submit = vi.fn(async () => ({ transactionHash: hex(5) }));
    await w.retryInFlight(id, { submit });
    expect(submit).toHaveBeenCalledExactlyOnceWith(...vi.mocked(relay.submit).mock.calls[0]);
    expect(prove).toHaveBeenCalledTimes(1);
    expect(w.inFlight()).toMatchObject([{ id, state: "broadcast", transactionHash: hex(5) }]);
  });

  it("leaves a failed retry reserved and refuses another attempt after the deadline", async () => {
    const { w, id, deadline, prove } = await queued();
    const outage = new Error("relay unavailable");
    const submit = vi.fn().mockRejectedValue(outage);
    w.chainTime = deadline - 1n;
    await expect(w.retryInFlight(id, { submit })).rejects.toBe(outage);
    expect(reservedByInFlight(w.inFlight(), w.chainTime)).toContain(hex(0xf000 + 61));
    w.chainTime = deadline + 1n;
    await expect(w.retryInFlight(id, { submit })).rejects.toThrow("action expired");
    expect(submit).toHaveBeenCalledTimes(1);
    expect(prove).toHaveBeenCalledTimes(1);
  });

  it.each(["expired", "mined", "replaced"] as const)(
    "refuses both resend paths after a slot is %s",
    async (state) => {
      const { w, id, prove } = await queued();
      await w.markInFlight(id, state);
      const direct = relayOf("direct", 9n);
      await expect(w.retryInFlight(id, direct)).rejects.toThrow("nothing left to send");
      await expect(w.sendNow(id, direct)).rejects.toThrow("already ended");
      expect(prove).toHaveBeenCalledTimes(1);
      expect(direct.submit).not.toHaveBeenCalled();
      expect(w.inFlight()[0].state).toBe(state);
    },
  );

  it("keeps a reservation when the relayer returns a nonfinal state", async () => {
    const { w, id } = await queued();
    const followBatch = vi.fn(async () => ({ state: "aggregating" }));
    await expect(w.followBatch(id, { followBatch })).rejects.toThrow("reports aggregating as final");
    expect(reservedByInFlight(w.inFlight(), 1000n)).toContain(hex(0xf000 + 61));
  });

  it("does not prove a direct replacement after the input has been spent", async () => {
    const { w, internals, id, prove } = await queued();
    internals.notes = () => [{ ...note(61, 100n), spent: true }];
    const direct = relayOf("direct", 9n);
    await expect(w.sendNow(id, direct)).rejects.toThrow("notes are already spent");
    expect(prove).toHaveBeenCalledTimes(1);
    expect(direct.submit).not.toHaveBeenCalled();
  });

  it("never sends, follows or re-proves an unknown request", async () => {
    const { w, prove } = wallet();
    const direct = relayOf("direct", 9n);
    const followBatch = vi.fn();
    await expect(w.retryInFlight("missing", direct)).rejects.toThrow("nothing left to send");
    await expect(w.followBatch("missing", { followBatch })).rejects.toThrow("not waiting in a batch");
    await expect(w.sendNow("missing", direct)).rejects.toThrow("not waiting in a batch");
    expect(prove).not.toHaveBeenCalled();
    expect(followBatch).not.toHaveBeenCalled();
    expect(direct.submit).not.toHaveBeenCalled();
  });
});

describe("a batch slot's funds while it waits", () => {
  /** A prover whose slot pays `change` back to the account as output 1. */
  const withChange = (change: bigint) =>
    vi.fn(async (kind: string, witness: { fee?: string }) => {
      const out = await prover()(kind, witness);
      return {
        ...out,
        result: {
          ...out.result,
          changeNote: {
            sk: [],
            blind: [],
            position: USDC.id,
            shares: change.toString(),
            cm: hex(0xa100),
          },
        },
      };
    });
  const own = (w: PositionWallet) => (w as unknown as { sk: number[] }).sk;

  it("counts its change in place of the note it spends, until the chain ends it", async () => {
    const { w, internals } = wallet(
      withChange(55n) as unknown as ReturnType<typeof prover>,
    );
    const held = { ...note(61, 100n), file: { sk: own(w) } } as HeldNote;
    internals.spendable = () => [held];
    internals.notes = () => [held];
    const out = await w.withdraw(
      undefined,
      USDC.id,
      40n,
      RECIPIENT,
      0n,
      relayOf("batch", 5n),
    );
    const [record] = w.inFlight();
    expect(inFlightOwnNotes(record)).toEqual([
      { position: USDC.id, shares: 55n, cm: hex(0xa100) },
    ]);
    const view = pool(64);
    expect(w.inFlightFunds(view)).toEqual([
      {
        id: out.batch!.inFlightId,
        operation: "withdraw",
        position: USDC.id,
        spends: 100n,
        change: 55n,
        batch: true,
      },
    ]);
    // Released by the relayer: its note is free again, and its change no longer counts.
    const state = internals.state as unknown as {
      inFlight: Parameters<typeof reconcileInFlightRecords>[0];
    };
    state.inFlight![0].released = true;
    expect(w.inFlightFunds(view)).toEqual([]);
    delete state.inFlight![0].released;
    // Past its deadline with its note unspent, the sync ends it: the same.
    reconcileInFlightRecords(state.inFlight, {
      chainTime: 2001n,
      spent: () => false,
      inserted: () => false,
    });
    expect(state.inFlight![0].state).toBe("expired");
    expect(w.inFlightFunds(view)).toEqual([]);
  });

  it("names the transaction that settled it, from the pool's logs", () => {
    const view = new PoolView({ number: 9, hash: "0x09", timestamp: 1_000 }, [
      {
        event: "Transact",
        nf: [hex(0xf001), hex(0xe001)],
        cm: [hex(0xa000), hex(0xa100), hex(0xa200)],
        firstIndex: 0,
        memoHash: hex(0),
        hint: hex(0),
        block: 8,
        index: 0,
        tx: hex(0xbb),
      },
    ]);
    const records = [
      {
        id: hex(1),
        operation: "withdraw" as const,
        state: "submitted" as const,
        createdAt: 1,
        updatedAt: 1,
        deadline: 2000n,
        nullifiers: [hex(0xf001), hex(0xe001)],
        commitments: [hex(0xa000), hex(0xa100), hex(0xa200)],
        notes: [],
        via: "relayer" as const,
        route: "batch" as const,
      },
    ];
    reconcileInFlightRecords(records, {
      chainTime: 1000n,
      spent: (nf) => view.isSpent(nf),
      inserted: (cm) => view.indexOf(cm) !== undefined,
      spentBy: (nf) => view.spentBy(nf),
    });
    expect(records[0]).toMatchObject({
      state: "mined",
      transactionHash: hex(0xbb),
    });
  });
});

describe("two batch slots of one wallet", () => {
  it("are followed at once, and one is sent now while the other is followed", async () => {
    // Each slot spends its own note: nullifiers and outputs follow the input's leaf.
    const prove = vi.fn(
      async (kind: string, witness: { fee?: string; inIndex: number[] }) => {
        const i = witness.inIndex[0];
        return {
          result: {
            method: kind === "batch" ? "batch" : "transact",
            root: hex(1),
            nf: [hex(0xf000 + i), hex(0xe000 + i)],
            cm: [hex(0xa000 + i), hex(0xa100 + i), hex(0xa200 + i)],
            relayer: RELAYER,
            recipient: RECIPIENT,
            fee: witness.fee ?? "0",
            actionHash: kind === "batch" ? BATCH_TAG : hex(0),
            memoHash: hex(0),
            hint: hex(0),
            expiry: 2000,
            publicValues: [],
            proof: "0x01",
            ...(kind === "batch" ? {} : { calldata: "0x02" }),
          },
          ms: 1,
        };
      },
    );
    const { w, internals } = wallet(
      prove as unknown as ReturnType<typeof prover>,
    );
    internals.notes = () => [note(61, 100n), note(62, 100n)];
    const slot = async (index: number, quoteId: string) => {
      internals.spendable = () => [note(index, 100n)];
      const out = await w.withdraw(undefined, USDC.id, 40n, RECIPIENT, 0n, {
        ...relayOf("batch", 5n),
        quoteId,
      });
      return out.batch!.inFlightId;
    };
    const a = await slot(61, "a1".repeat(32));
    const b = await slot(62, "b2".repeat(32));
    // The relayer answers each slot's final state only when the test says so.
    const finish = new Map<string, (status: RelayStatus) => void>();
    const relay = {
      followBatch: (quoteId: string) =>
        new Promise<RelayStatus>((resolve) => finish.set(quoteId, resolve)),
    };
    const followA = w.followBatch(a, relay);
    const followB = w.followBatch(b, relay);
    await vi.waitFor(() => expect(finish.size).toBe(2));
    // An action runs beside both: slot A sent now on the direct route, over note 61.
    const now = await w.sendNow(a, relayOf("direct", 9n));
    expect(now.transactionHash).toBe("0xd1");
    expect(prove.mock.calls.at(-1)?.[1]).toMatchObject({
      inIndex: [61],
      fee: "9",
    });
    // Both reach a final state at once: neither waits for, or refuses, the other.
    finish.get("a1".repeat(32))!({
      state: "skipped",
      reason: "NullifierSpent",
    });
    finish.get("b2".repeat(32))!({
      state: "settled",
      transactionHash: hex(0xbb),
    });
    await expect(Promise.all([followA, followB])).resolves.toEqual([
      { state: "skipped", reason: "NullifierSpent" },
      { state: "settled", transactionHash: hex(0xbb) },
    ]);
    const records = new Map(w.inFlight().map((r) => [r.id, r]));
    expect(records.get(a)?.released).toBe(true);
    expect(records.get(b)).toMatchObject({
      state: "broadcast",
      transactionHash: hex(0xbb),
    });
    expect(records.get(b)?.released).toBeUndefined();
    // The wallet is free for the next action.
    internals.spendable = () => [note(63, 100n)];
    await expect(
      w.withdraw(undefined, USDC.id, 40n, RECIPIENT, 0n, relayOf("direct", 9n)),
    ).resolves.toMatchObject({ transactionHash: "0xd1" });
  });
});

describe("the root a batch slot names", () => {
  /** 64 deposits, with roots committed over the first `committed` counts of them, in order. */
  const rooted = (committed: number[]) =>
    new PoolView({ number: 7, hash: "0x07", timestamp: 1_000 }, [
      ...Array.from(
        { length: 64 },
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
      ...committed.map(
        (leaves, i): PoolEvent => ({
          event: "RootCommitted",
          root: hex(leaves === 64 ? 1 : 0x100 + i),
          leaves,
          block: 2 + i,
          index: 0,
          tx: "0x",
        }),
      ),
    ]);

  it("is the newest committed root holding its notes, never the current one", async () => {
    const { w, internals, prove } = wallet();
    const view = rooted([32, 64]);
    w.sync = async () => view;
    const currentRoot = vi.fn(async () => hex(9));
    internals.pool = { ...(internals.pool as object), currentRoot };
    // Its 12-hour quote is fine: the root is committed, so nothing has to land first.
    await w.withdraw(undefined, USDC.id, 40n, RECIPIENT, 0n, {
      ...relayOf("batch", 5n),
      deadline: 1_000n + 43_200n,
    });
    expect(prove.mock.calls[0][0]).toBe("batch");
    expect(currentRoot).not.toHaveBeenCalled();
    // The prover named the newest root (hex(1), over all 64 leaves): the wallet checks it.
    expect(prove.mock.calls[0][1]).toMatchObject({
      leaves: view.witnessLeaves(64),
    });
  });

  it("waits an hour at most when only the pool's current root holds its notes", async () => {
    const { w, internals, prove } = wallet();
    w.sync = async () => rooted([32]);
    void internals;
    const fresh = { ...relayOf("batch", 5n), newRoot: true };
    await expect(
      w.withdraw(undefined, USDC.id, 40n, RECIPIENT, 0n, {
        ...fresh,
        deadline: 1_000n + 14_400n,
      }),
    ).rejects.toThrow("the batch can wait at most an hour for them");
    expect(prove).not.toHaveBeenCalled();
    await w.withdraw(undefined, USDC.id, 40n, RECIPIENT, 0n, {
      ...fresh,
      deadline: 1_000n + 3_600n,
    });
    expect(prove.mock.calls[0][0]).toBe("batch");
  });
});
