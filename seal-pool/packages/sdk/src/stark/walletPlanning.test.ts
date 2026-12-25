// Exercise wallet input selection through the public API. The prover records
// public fields only. The proof checks below use the pinned WASM verifier.
import {
  Interface,
  JsonRpcProvider,
  Mnemonic,
  toBeHex,
  type TransactionRequest,
  VoidSigner,
  ZeroHash,
} from "ethers";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ERC20, SEAL_POOL } from "./abi.js";
import { decodeSealAddress } from "./address.js";
import { type PoolEvent, PoolView } from "./history.js";
import { otherMode, type PoolPosition, positionId } from "./position.js";
import { nodeProve, type TransactWitness } from "./types.js";
import type { PositionActionRelay } from "./relay.js";
import { loadNodeProver, treeRoot } from "./testProver.js";
import {
  emptyPositionWalletState,
  type IntentRequest,
  NeedsConsolidationError,
  PositionWallet,
  RelayFeeRoseError,
  relayOperation,
} from "./wallet.js";

const helpers = await loadNodeProver();
const chain = 31337n;
const pool = toBeHex(1, 20);
const token = toBeHex(2, 20);
const adapter = toBeHex(3, 20);
const executor = toBeHex(4, 20);
const idle = positionId(token, "idle");
const earning = otherMode(idle);
const positions: PoolPosition[] = [
  { id: idle, token, mode: "idle", symbol: "TEST", decimals: 6 },
  { id: earning, token, mode: "aave", symbol: "TEST", decimals: 6 },
];
const order = {
  sellPosition: idle,
  buyPosition: earning,
  sellShares: 30n,
  startAmount: 31n,
  endAmount: 29n,
  auctionStart: 1_000n,
  auctionEnd: 1_200n,
  expiresAt: 1_400n,
} satisfies IntentRequest;

function account(
  amounts: number[],
  committed = amounts.length,
  position = idle,
) {
  const state = emptyPositionWalletState(chain, pool);
  const rpc = new JsonRpcProvider("http://127.0.0.1:1");
  onTestFinished(() => rpc.destroy());
  const prove = vi.fn(
    async (
      _kind: string,
      _selection: Pick<
        TransactWitness,
        "inIndex" | "publicOut" | "feePre" | "feeShares"
      >,
    ): Promise<never> => {
      throw new Error("Reached the prover");
    },
  );
  const wallet = new PositionWallet({
    chainId: chain,
    pool,
    deploymentBlock: 0,
    words: Mnemonic.fromEntropy(new Uint8Array(32)).phrase,
    positions,
    adapters: { intent: adapter, convert: adapter },
    rpc,
    state,
    helpers,
    // Keep words and note openings out of mock calls and assertion failures.
    prove: (
      kind: string,
      { inIndex, publicOut, feePre, feeShares }: TransactWitness,
    ) => prove(kind, { inIndex, publicOut, feePre, feeShares }),
    save: async () => {},
  });
  const at = { block: 1, tx: toBeHex(1, 32) };
  const logs: PoolEvent[] = [
    {
      ...at,
      index: 0,
      event: "PositionRegistered",
      token,
      positionId: position,
      mode: position === idle ? 0 : 1,
    },
  ];
  for (const [leaf, amount] of amounts.entries()) {
    const blind = [leaf + 1, 0, 0, 0, 0, 0, 0];
    const shares = String(amount);
    const cm = helpers.noteCommitment(
      position,
      shares,
      helpers.precommitment(wallet.pk, blind),
    );
    state.notes.push({ cm, blind, shares, position, source: "received" });
    logs.push({
      ...at,
      index: logs.length,
      event: "Deposit",
      positionId: position,
      amount: shares,
      shares,
      leaf,
      cm,
      hint: ZeroHash,
    });
    if (leaf + 1 === committed)
      logs.push({
        ...at,
        index: logs.length,
        event: "RootCommitted",
        root: treeRoot(
          helpers,
          state.notes.map((n) => n.cm),
        ),
        leaves: committed,
      });
  }
  const view = new PoolView(
    { number: 1, hash: toBeHex(2, 32), timestamp: 1_000 },
    logs,
  );
  const everyRoot = treeRoot(
    helpers,
    state.notes.map((n) => n.cm),
  );
  const sync = vi.spyOn(wallet.history, "sync").mockResolvedValue(view);
  function commitAll() {
    sync.mockResolvedValue(
      new PoolView({ number: 2, hash: toBeHex(3, 32), timestamp: 1_010 }, [
        ...logs,
        {
          block: 2,
          index: 0,
          tx: toBeHex(4, 32),
          event: "RootCommitted",
          root: everyRoot,
          leaves: amounts.length,
        },
      ]),
    );
  }
  const submit = vi.fn(async () => {});
  const relay: PositionActionRelay = {
    executor,
    deadline: 1_200n,
    feePosition: position,
    submit,
  };
  const cms = state.notes.map(({ cm }) => cm);
  function unchanged() {
    expect(prove).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(wallet.inFlight()).toEqual([]);
    expect(
      wallet
        .spendable(view, position)
        .map((n) => n.cm)
        .sort(),
    ).toEqual([...cms].sort());
  }
  return {
    wallet,
    rpc,
    state,
    prove,
    submit,
    relay,
    cms,
    unchanged,
    commitAll,
  };
}

describe("deposit approvals", () => {
  it.each([
    { allowance: 0n, approvals: [25n] },
    { allowance: 7n, approvals: [0n, 25n] },
    { allowance: 25n, approvals: [] },
    { allowance: 30n, approvals: [] },
  ])(
    "checks minimum shares after confirming approvals from an allowance of $allowance",
    async ({ allowance, approvals }) => {
      const { wallet, rpc, unchanged } = account([]);
      const confirmed: bigint[] = [];
      const sendTransaction = vi.fn(
        async ({ to, data, value }: TransactionRequest) => {
          expect(to).toBe(token);
          expect(value).toBe(0n);
          const [spender, amount] = ERC20.decodeFunctionData("approve", data!);
          expect(spender).toBe(pool);
          const hash = toBeHex(confirmed.length + 1, 32);
          return {
            hash,
            wait: async () => {
              confirmed.push(amount);
              return { hash, status: 1 };
            },
          };
        },
      );
      const signer = Object.assign(new VoidSigner(executor), {
        sendTransaction,
      });
      const calls = vi
        .spyOn(rpc, "call")
        .mockImplementation(async ({ to, data }) => {
          if (to === token) {
            expect(
              Array.from(ERC20.decodeFunctionData("allowance", data!)),
            ).toEqual([executor, pool]);
            return ERC20.encodeFunctionResult("allowance", [allowance]);
          }
          expect(to).toBe(pool);
          expect(confirmed).toEqual(approvals);
          expect(
            Array.from(SEAL_POOL.decodeFunctionData("previewDeposit", data!)),
          ).toEqual([token, 0n, 25n]);
          return SEAL_POOL.encodeFunctionResult("previewDeposit", [24n]);
        });
      await expect(wallet.deposit(signer, idle, 25n, 25n)).rejects.toThrow(
        "now gets 24 shares, fewer than the minimum 25",
      );
      expect(calls).toHaveBeenCalledTimes(2);
      expect(sendTransaction).toHaveBeenCalledTimes(approvals.length);
      unchanged();
    },
  );
});

describe("payment and withdrawal inputs", () => {
  it("binds the account to its deployment and its viewing key to the payment address", () => {
    const { wallet, state, unchanged } = account([30]);
    for (const other of [{ chainId: 1n }, { pool: adapter }]) {
      expect(
        () => new PositionWallet({ ...wallet.options, state, ...other }),
      ).toThrow("another pool");
    }
    expect(decodeSealAddress(wallet.paymentAddress()).viewingKey).toEqual(
      wallet.viewingPublicKey,
    );
    unchanged();
  });

  it("maps wallet actions to the correct relayer operation", () => {
    for (const payment of [
      "transfer",
      "direct",
      "split",
      "claim",
      "reclaim",
    ] as const)
      expect(relayOperation(payment)).toBe("transfer");
    for (const action of ["withdraw", "convert", "consolidate"] as const)
      expect(relayOperation(action)).toBe(action);
    expect(() => relayOperation("rfq")).toThrow("does not submit rfq");
  });

  it("does not count a saved amount that differs from the confirmed note", async () => {
    const { wallet, state, prove, submit } = account([30]);
    state.notes[0].shares = "31";
    await expect(wallet.balances()).rejects.toThrow(
      "A stored note does not match its commitment",
    );
    expect(prove).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(wallet.inFlight()).toEqual([]);
  });

  it("does not reserve a lone note for consolidation", async () => {
    const { wallet, unchanged } = account([30]);
    await expect(wallet.consolidate(undefined, idle)).rejects.toThrow(
      "fewer than two notes",
    );
    unchanged();
  });

  it("refuses to claim or reclaim an ordinary note", async () => {
    const { wallet, cms, unchanged } = account([30]);
    await expect(wallet.claim(undefined, cms[0])).rejects.toThrow(
      "may not claim",
    );
    await expect(wallet.reclaim(undefined, cms[0])).rejects.toThrow(
      "may not reclaim",
    );
    unchanged();
  });

  it("keeps explicit input selection even when other notes could fund a withdrawal", async () => {
    const { wallet, cms, relay, unchanged } = account([30, 20, 10]);
    for (const notes of [[], cms, [cms[2]]]) {
      await expect(
        wallet.withdraw(undefined, idle, 20n, adapter, 0n, relay, { notes }),
      ).rejects.toThrow("Name one or two spendable notes");
    }
    unchanged();
  });

  it("requires a new quote for an uncommitted withdrawal without reserving notes", async () => {
    const { wallet, cms, relay, unchanged } = account([20, 15], 1);
    await wallet.sync();
    expect(wallet.commitsRoot(idle, 20n)).toBe(false);
    expect(wallet.commitsRoot(idle, 25n)).toBe(true);
    expect(wallet.commitsRoot(idle, 25n, [cms[0], cms[1]])).toBe(true);
    expect(wallet.commitsRoot(idle, 36n)).toBe(false);
    await expect(
      wallet.withdraw(undefined, idle, 25n, adapter, 0n, relay),
    ).rejects.toThrow("ask it for a new quote");
    unchanged();
  });

  it("checks the idle minimum locally without sending shares to the RPC", async () => {
    const { wallet, rpc, relay, unchanged } = account([30]);
    const calls = vi.spyOn(rpc, "call");
    await expect(
      wallet.withdraw(undefined, idle, 25n, adapter, 26n, relay),
    ).rejects.toThrow("now pays 25, less than the minimum 26");
    expect(calls).not.toHaveBeenCalled();
    unchanged();
  });

  it("rechecks the minimum against the current Aave balances before proving", async () => {
    const { wallet, rpc, relay, unchanged } = account([30_000_000], 1, earning);
    const receipt = toBeHex(5, 20);
    const market = toBeHex(6, 20);
    const reserve = new Interface([
      "function getReserveNormalizedIncome(address) view returns (uint256)",
    ]);
    vi.spyOn(rpc, "getBlockNumber").mockResolvedValue(77);
    vi.spyOn(rpc, "call").mockImplementation(async ({ to, data, blockTag }) => {
      expect(blockTag).toBe(77);
      if (to === receipt) {
        expect(data).toBe(ERC20.encodeFunctionData("balanceOf", [pool]));
        return ERC20.encodeFunctionResult("balanceOf", [99n]);
      }
      if (to === market) {
        expect(data).toBe(
          reserve.encodeFunctionData("getReserveNormalizedIncome", [token]),
        );
        return reserve.encodeFunctionResult("getReserveNormalizedIncome", [
          10n ** 27n,
        ]);
      }
      expect(to).toBe(pool);
      const call = SEAL_POOL.parseTransaction({ data: data! })!;
      switch (call.name) {
        case "totalShares":
          expect([...call.args]).toEqual([BigInt(earning)]);
          return SEAL_POOL.encodeFunctionResult(call.name, [100_000_000n]);
        case "aTokenOf":
          expect([...call.args]).toEqual([token]);
          return SEAL_POOL.encodeFunctionResult(call.name, [receipt]);
        case "aavePool":
          return SEAL_POOL.encodeFunctionResult(call.name, [market]);
        default:
          throw new Error("Unexpected pool read");
      }
    });
    // Floor 25,000,000 * (99 + 1) / (100,000,000 + 1,000,000) to 24.
    await expect(
      wallet.withdraw(undefined, earning, 25_000_000n, adapter, 25n, relay),
    ).rejects.toThrow("now pays 24, less than the minimum 25");
    unchanged();
  });
});

describe("a prover reply without the proof bytes", () => {
  it.each([
    ["direct", "The transact proof does not verify"],
    ["batch", "The batch slot proof does not verify"],
    ["consolidate", "The consolidation proof does not verify"],
  ] as const)(
    "keeps every note available on the %s route",
    async (route, reason) => {
      const { wallet, relay, unchanged } = account([30, 20]);
      // The pinned WASM verifier checks each incomplete reply.
      const empty = { proof: "0x", publicValues: [] };
      wallet.options.prove = nodeProve({
        proveTransact: () => ({ ...empty, method: "transact" }),
        proveBatch: () => ({ ...empty, method: "batch" }),
        proveConsolidate: () => ({ ...empty, method: "consolidate" }),
      });
      const onProof = vi.fn();
      wallet.options.onProof = () => onProof();
      const action =
        route === "consolidate"
          ? wallet.consolidate(undefined, idle)
          : wallet.withdraw(undefined, idle, 20n, adapter, 0n, {
              ...relay,
              route,
            });
      await expect(action).rejects.toThrow(reason);
      expect(onProof).not.toHaveBeenCalled();
      unchanged();
    },
  );
});

describe("orders and consolidation", () => {
  it("requires a consolidation if the price of a new root takes the order past two notes", async () => {
    const { wallet, cms, unchanged } = account([20, 10, 10], 1);
    const commit = vi.fn();
    const rootCommit = {
      commit,
      fee: { precommitment: toBeHex(5, 32), shares: 1n },
    };
    await expect(
      wallet.prepareIntent({ ...order, rootCommit }),
    ).rejects.toBeInstanceOf(NeedsConsolidationError);
    await expect(
      wallet.prepareIntent({ ...order, rootCommit, notes: cms.slice(0, 2) }),
    ).rejects.toThrow("don't hold the order and its fee");
    expect(commit).not.toHaveBeenCalled();
    unchanged();
  });

  it("does not pay a root fee if a committed pair already covers the order", async () => {
    const { wallet, prove, submit } = account([20, 10, 35], 2);
    const commit = vi.fn();
    await expect(
      wallet.prepareIntent({
        ...order,
        rootCommit: {
          commit,
          fee: { precommitment: toBeHex(5, 32), shares: 1n },
        },
      }),
    ).rejects.toThrow("Reached the prover");
    expect(commit).not.toHaveBeenCalled();
    expect(prove).toHaveBeenCalledOnce();
    const [kind, witness] = prove.mock.calls[0];
    expect(kind).toBe("transact");
    expect(witness).toMatchObject({ inIndex: [0, 1], publicOut: "30" });
    expect(witness.feeShares).toBeUndefined();
    expect(witness.feePre).toBeUndefined();
    expect(submit).not.toHaveBeenCalled();
  });

  it("can retry a refused root commit and select a second input for its fee", async () => {
    const { wallet, state, prove, submit, unchanged, commitAll } = account(
      [30, 7],
      0,
    );
    const fee = { precommitment: toBeHex(5, 32), shares: 1n };
    const commit = vi
      .fn(async () => commitAll())
      .mockRejectedValueOnce(new Error("Commit refused"));
    const request = { ...order, rootCommit: { commit, fee } };

    await expect(wallet.prepareIntent(request)).rejects.toThrow(
      "Commit refused",
    );
    expect(state.intents).toEqual([]);
    unchanged();

    await expect(wallet.prepareIntent(request)).rejects.toThrow(
      "Reached the prover",
    );
    expect(commit).toHaveBeenCalledTimes(2);
    expect(prove).toHaveBeenCalledExactlyOnceWith("transact", {
      inIndex: [0, 1],
      publicOut: "30",
      feePre: fee.precommitment,
      feeShares: "1",
    });
    expect(state.intents).toEqual([]);
    expect(wallet.inFlight()).toEqual([]);
    expect(submit).not.toHaveBeenCalled();
  });

  it("keeps all notes free when a consolidation cannot also fund its private fee note", async () => {
    const { wallet, relay, unchanged } = account([30, 10]);
    await expect(wallet.consolidate(undefined, idle, relay)).rejects.toThrow(
      "pays a fee note",
    );
    const fee = { precommitment: toBeHex(5, 32), shares: 1n };
    await expect(
      wallet.consolidate(undefined, idle, { ...relay, fee }),
    ).rejects.toThrow("No note of this position pays");
    unchanged();
  });

  it.each([
    { committed: 2, newRoot: true },
    { committed: 3, newRoot: false },
  ])(
    "prices consolidation before a fragmented withdrawal with $committed committed leaves",
    async ({ committed, newRoot }) => {
      const { wallet, relay, unchanged } = account([30, 20, 10], committed);
      const next = vi.fn(async () => {
        throw new Error("Consolidation unavailable");
      });
      await expect(
        wallet.withdraw(undefined, idle, 55n, adapter, 0n, { ...relay, next }),
      ).rejects.toThrow("Consolidation unavailable");
      expect(next).toHaveBeenCalledExactlyOnceWith("consolidate", idle, {
        newRoot,
      });
      unchanged();
    },
  );

  it("rechecks which notes can pay a consolidation quote that now includes a root commit", async () => {
    const { wallet, relay, unchanged } = account([30, 20, 10], 2);
    const first = { precommitment: toBeHex(5, 32), shares: 1n };
    const requote = vi.fn(async () => ({
      ...relay,
      newRoot: true,
      fee: { ...first, shares: 31n },
    }));
    // The caller allowed the larger fee: the notes are picked again for it.
    await expect(
      wallet.consolidate(undefined, idle, {
        ...relay,
        fee: first,
        requote,
        maxFee: 31n,
      }),
    ).rejects.toThrow("No note of this position pays");
    expect(requote).toHaveBeenCalledExactlyOnceWith(true);
    unchanged();
  });

  it("refuses a consolidation quote asked again for more than the reviewed fee", async () => {
    const { wallet, prove, relay, submit, unchanged } = account([30, 20, 10], 2);
    const first = { precommitment: toBeHex(5, 32), shares: 1n };
    const requote = vi.fn(async () => ({
      ...relay,
      newRoot: true,
      fee: { ...first, shares: 2n },
    }));
    await expect(
      wallet.consolidate(undefined, idle, { ...relay, fee: first, requote }),
    ).rejects.toBeInstanceOf(RelayFeeRoseError);
    expect(requote).toHaveBeenCalledExactlyOnceWith(true);
    expect(prove).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    unchanged();
  });

  it("uses the smallest sufficient note outside the merge to fund the fee", async () => {
    const { wallet, prove, relay, submit } = account([
      100, 90, 80, 70, 60, 50, 40, 30, 20, 10, 5,
    ]);
    const fee = { precommitment: toBeHex(5, 32), shares: 9n };
    await expect(
      wallet.consolidate(undefined, idle, { ...relay, fee }),
    ).rejects.toThrow("Reached the prover");
    expect(prove).toHaveBeenCalledExactlyOnceWith(
      "transact",
      expect.objectContaining({
        inIndex: [9],
        feeShares: "9",
        feePre: fee.precommitment,
      }),
    );
    expect(submit).not.toHaveBeenCalled();
    expect(wallet.inFlight()).toEqual([]);
  });
});

describe("conversion quotes", () => {
  it("rejects another token, a private fee and an absent conversion adapter", async () => {
    const { wallet, relay, unchanged } = account([30]);
    await expect(
      wallet.convert(undefined, idle, positionId(executor, "aave"), 20n, 10n),
    ).rejects.toThrow("same token's other position");
    const fee = { precommitment: toBeHex(5, 32), shares: 1n };
    await expect(
      wallet.convert(undefined, idle, earning, 20n, 10n, { ...relay, fee }),
    ).rejects.toThrow("pays its fee from the converted asset");
    const unconfigured = new PositionWallet({
      ...wallet.options,
      adapters: {},
    });
    await expect(
      unconfigured.convert(undefined, idle, earning, 20n, 10n),
    ).rejects.toThrow("no conversion adapter");
    unchanged();
  });

  it("checks the minimum against the destination preview after paying the fee", async () => {
    const { wallet, rpc, relay, unchanged } = account([30]);
    const reads = vi.spyOn(rpc, "call").mockImplementation(async (request) => {
      const tx = SEAL_POOL.parseTransaction({ data: request.data! })!;
      expect(tx.name).toBe("previewDeposit");
      expect([...tx.args]).toEqual([token, 1n, 18n]);
      return SEAL_POOL.encodeFunctionResult(tx.name, [15n]);
    });
    const convert = (publicFee: bigint) =>
      wallet.convert(undefined, idle, earning, 20n, 16n, {
        ...relay,
        publicFee,
      });
    await expect(convert(20n)).rejects.toThrow("does not cover the relay fee");
    expect(reads).not.toHaveBeenCalled();
    await expect(convert(2n)).rejects.toThrow(
      "now gets 15 shares, fewer than the minimum 16",
    );
    expect(reads).toHaveBeenCalledOnce();
    unchanged();
  });
});
