import { describe, expect, it, vi } from "vitest";
import { VoidSigner } from "ethers";
import {
  PositionWallet,
  WrongNetworkError,
  type PositionWalletState,
} from "../src/stark/wallet.js";
import {
  mergeInFlight,
  reconcileInFlightRecords,
  reservedByInFlight,
} from "../src/stark/inFlight.js";
import { RECIPIENT, USDC, hex, relayOf, wallet } from "./support/withdrawal.js";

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
      estimateGas: async () => 5_616_204n,
      sendTransaction,
    });
    return w.withdraw(signer, USDC.id, 40n, RECIPIENT, 0n);
  };

  it.each([
    [5_616_204n, 7_020_255n],
    [5_616_205n, 7_020_257n],
    [14_000_000n, 16_777_216n],
  ])(
    "buffers a self-paid withdrawal estimated at %s gas",
    async (estimate, limit) => {
      const { w } = wallet();
      const estimateGas = vi.fn(async (_call: object) => estimate);
      const sendTransaction = vi.fn(async (_call: unknown) => ({
        hash,
        wait: async () => ({ hash, status: 1 }),
      }));
      const signer = Object.assign(new VoidSigner(RECIPIENT), {
        estimateGas,
        sendTransaction,
      });
      await w.withdraw(signer, USDC.id, 40n, RECIPIENT, 0n);
      expect(estimateGas).toHaveBeenCalledTimes(1);
      expect(sendTransaction).toHaveBeenCalledTimes(1);
      // Naming the pool's network: a wallet on another one refuses it.
      expect(sendTransaction).toHaveBeenCalledWith({
        ...estimateGas.mock.calls[0][0],
        gasLimit: limit,
        chainId: 11155111n,
      });
    },
  );

  it.each(["withdraw", "deposit"] as const)(
    "rejects an over-limit Ethereum %s before sending the transaction",
    async (operation) => {
      const { w, rpc, internals } = wallet({ chainId: 1n });
      const sendTransaction = vi.fn(async () => {
        throw new Error("Unexpected signing request");
      });
      const signer = Object.assign(new VoidSigner(RECIPIENT), {
        estimateGas: async () => 16_777_217n,
        sendTransaction,
      });
      if (operation === "deposit") {
        vi.spyOn(rpc, "call").mockResolvedValue(hex(40));
        internals.pool = { previewDeposit: async () => 40n };
      }
      const tx =
        operation === "withdraw"
          ? w.withdraw(signer, USDC.id, 40n, RECIPIENT, 0n)
          : w.deposit(signer, USDC.id, 40n, 0n);
      await expect(tx).rejects.toThrow(
        "exceeds the Ethereum transaction gas limit",
      );
      expect(sendTransaction).not.toHaveBeenCalled();
      expect(w.inFlight()).toHaveLength(0);
    },
  );

  it.each([
    [1n, 16_777_216n],
    [11155111n, 16_777_217n],
  ])(
    "preserves a supported withdrawal estimate on chain %s",
    async (chainId, gasLimit) => {
      const { w } = wallet({ chainId });
      const sendTransaction = vi.fn(async (_call: unknown) => ({
        hash,
        wait: async () => ({ hash, status: 1 }),
      }));
      const signer = Object.assign(new VoidSigner(RECIPIENT), {
        estimateGas: async () => gasLimit,
        sendTransaction,
      });
      await w.withdraw(signer, USDC.id, 40n, RECIPIENT, 0n);
      expect(sendTransaction).toHaveBeenCalledWith(
        expect.objectContaining({ gasLimit }),
      );
    },
  );

  it("leaves the notes available when estimating a withdrawal fails", async () => {
    const { w } = wallet();
    const failure = new Error("Gas estimate unavailable");
    const sendTransaction = vi.fn();
    const signer = Object.assign(new VoidSigner(RECIPIENT), {
      estimateGas: async () => {
        throw failure;
      },
      sendTransaction,
    });
    await expect(w.withdraw(signer, USDC.id, 40n, RECIPIENT, 0n)).rejects.toBe(
      failure,
    );
    expect(sendTransaction).not.toHaveBeenCalled();
    expect(w.inFlight()).toHaveLength(0);
  });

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

  it("releases the input when the signer finds its wallet on another network", async () => {
    const { w, saved } = wallet();
    const error = new WrongNetworkError("Switch your wallet to Sepolia.");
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
