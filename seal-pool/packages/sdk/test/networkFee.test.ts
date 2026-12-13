import { expect, it, vi } from "vitest";
import * as utils from "ethers";
import { quoteNetworkFee } from "../src/networkFee.js";
import type { NetworkFeeRpc } from "../src/networkFee.js";

const blockHash = "0x" + "ab".repeat(32);
function fixture(chainId: number) {
  const abi = new utils.Interface([
    "function getL1Fee(bytes) view returns(uint256)",
    "function getL1FeeUpperBound(uint256) view returns(uint256)",
    "function getOperatorFee(uint256) view returns(uint256)",
  ]);
  const calls: { name: string; args: utils.Result }[] = [];
  const rpc: NetworkFeeRpc = {
    send: async () => chainId.toString(),
    getBlock: async () => ({ number: 1, hash: blockHash, timestamp: 1 }),
    call: async (tx) => {
      expect(tx.blockTag).toBe(1);
      const parsed = abi.parseTransaction(tx)!;
      calls.push(parsed);
      return abi.encodeFunctionResult(parsed.name, [
        parsed.name === "getOperatorFee" ? 50 : 100,
      ]);
    },
  };
  return { rpc, calls };
}
const request = {
  gasLimit: 1000n,
  maxFeePerGas: 10n,
  unsignedTransactionSize: 2000,
};
it("uses the actual isolated Base chain ID and retains its OP fee model", async () => {
  const { rpc } = fixture(31338);
  const profile = {
    chainId: 31338n,
    model: "op-stack" as const,
    gasPriceOracle: `0x${"1".repeat(40)}`,
  };
  expect(await quoteNetworkFee(rpc, profile, request)).toMatchObject({
    l1DataWei: 100n,
    operatorWei: 50n,
  });
  await expect(
    quoteNetworkFee(rpc, { ...profile, chainId: 8453n }, request),
  ).rejects.toThrow("Wrong fee network");
  await expect(
    quoteNetworkFee(rpc, { chainId: 31338n, model: "ethereum" }, request),
  ).rejects.toThrow("Unqualified");
});
it("includes OP L1 and operator fees and passes unsigned byte size without duplicate signature padding", async () => {
  const { rpc, calls } = fixture(8453);
  const quote = await quoteNetworkFee(
    rpc,
    {
      chainId: 8453n,
      model: "op-stack",
      gasPriceOracle: `0x${"1".repeat(40)}`,
    },
    request,
  );
  expect(quote).toMatchObject({
    executionWei: 10000n,
    l1DataWei: 100n,
    operatorWei: 50n,
    totalWei: 10150n,
    dataEstimate: "size-bound",
  });
  expect(
    calls
      .find((call) => call.name === "getL1FeeUpperBound")
      ?.args[0].toString(),
  ).toBe("2000");
});
it("does not add data costs twice on Arbitrum and leaves Ethereum fees unsplit", async () => {
  const arb = fixture(42161);
  await expect(
    quoteNetworkFee(arb.rpc, { chainId: 42161n, model: "arbitrum" }, request),
  ).rejects.toThrow(/include L1/);
  expect(
    await quoteNetworkFee(
      arb.rpc,
      { chainId: 42161n, model: "arbitrum" },
      { ...request, gasIncludesL1: true },
    ),
  ).toMatchObject({ totalWei: 10000n, dataEstimate: "included-in-gas" });
  expect(arb.calls).toHaveLength(0);
  const eth = fixture(1);
  expect(
    (
      await quoteNetworkFee(
        eth.rpc,
        { chainId: 1n, model: "ethereum" },
        request,
      )
    ).totalWei,
  ).toBe(10000n);
});
it("fails on wrong chain, missing OP oracle, unavailable fee reads and changed blocks", async () => {
  const f = fixture(8453);
  await expect(
    quoteNetworkFee(f.rpc, { chainId: 1n, model: "ethereum" }, request),
  ).rejects.toThrow(/network/);
  await expect(
    quoteNetworkFee(f.rpc, { chainId: 8453n, model: "op-stack" }, request),
  ).rejects.toThrow(/oracle/);
  const profile = {
    chainId: 8453n,
    model: "op-stack" as const,
    gasPriceOracle: `0x${"1".repeat(40)}`,
  };
  vi.spyOn(f.rpc, "call").mockRejectedValueOnce(
    new Error("oracle unavailable"),
  );
  await expect(quoteNetworkFee(f.rpc, profile, request)).rejects.toThrow(
    /unavailable/,
  );
  vi.spyOn(f.rpc, "getBlock").mockImplementation(async (tag) => ({
    number: 1,
    hash: tag === "latest" ? blockHash : utils.ZeroHash,
    timestamp: 1,
  }));
  await expect(quoteNetworkFee(f.rpc, profile, request)).rejects.toThrow(
    /changed/,
  );
});

it("requires a positive uint256 gas limit and price before querying Ethereum", async () => {
  const { rpc } = fixture(1);
  const send = vi.spyOn(rpc, "send");
  const profile = { chainId: 1n, model: "ethereum" } as const;
  for (const value of [0n, -1n, 1n << 256n]) {
    for (const field of ["gasLimit", "maxFeePerGas"]) {
      await expect(
        quoteNetworkFee(rpc, profile, { ...request, [field]: value }),
      ).rejects.toThrow("Invalid network fee request");
    }
  }
  expect(send).not.toHaveBeenCalled();
  await expect(
    quoteNetworkFee(rpc, profile, { ...request, gasIncludesL1: true }),
  ).rejects.toThrow("Unexpected bundled L1 gas estimate");
  vi.spyOn(rpc, "getBlock").mockResolvedValueOnce(null);
  await expect(quoteNetworkFee(rpc, profile, request)).rejects.toThrow(
    "Fee block unavailable",
  );
});

it("uses exactly one data estimate for an OP transaction and sends its original bytes to the oracle", async () => {
  const { rpc, calls } = fixture(8453);
  const profile = {
    chainId: 8453n,
    model: "op-stack",
    gasPriceOracle: utils.toBeHex(1, 20),
  } as const;
  const { gasLimit, maxFeePerGas } = request;
  const gas = { gasLimit, maxFeePerGas };
  const unsignedTransaction = utils.Transaction.from({
    chainId: profile.chainId,
    type: 2,
    ...gas,
  }).unsignedSerialized;
  for (const invalid of [gas, { ...request, unsignedTransaction }]) {
    await expect(quoteNetworkFee(rpc, profile, invalid)).rejects.toThrow(
      /exclusively/,
    );
  }
  for (const size of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await expect(
      quoteNetworkFee(rpc, profile, { ...gas, unsignedTransactionSize: size }),
    ).rejects.toThrow("Invalid transaction byte budget");
  }
  for (const bytes of ["0x", "not hex"]) {
    await expect(
      quoteNetworkFee(rpc, profile, { ...gas, unsignedTransaction: bytes }),
    ).rejects.toThrow("Invalid serialized transaction");
  }
  expect(calls).toHaveLength(0);
  const quote = await quoteNetworkFee(rpc, profile, {
    ...gas,
    unsignedTransaction,
  });
  expect(quote).toMatchObject({ dataEstimate: "serialized", totalWei: 10150n });
  expect(calls).toHaveLength(2);
  expect(calls.find((call) => call.name === "getL1Fee")?.args[0]).toBe(
    unsignedTransaction,
  );
  expect(calls.find((call) => call.name === "getOperatorFee")?.args[0]).toBe(
    gasLimit,
  );
});

it("keeps the chain and budget from the start of an Ethereum fee request", async () => {
  const { rpc } = fixture(1);
  const profile = { chainId: 1n, model: "ethereum" as const };
  const budget = { ...request };
  const pending = quoteNetworkFee(rpc, profile, budget);
  budget.gasLimit = 0n;
  budget.maxFeePerGas = 0n;
  profile.chainId = 8453n;
  expect(await pending).toMatchObject({
    executionWei: 10000n,
    totalWei: 10000n,
  });
});

it("pins the oracle, transaction size and operator gas to one estimate", async () => {
  const { rpc, calls } = fixture(8453);
  const sent = vi.spyOn(rpc, "call");
  const oracle = utils.toBeHex(1, 20);
  const profile = {
    chainId: 8453n,
    model: "op-stack" as const,
    gasPriceOracle: oracle,
  };
  const budget = { ...request };
  const pending = quoteNetworkFee(rpc, profile, budget);
  profile.gasPriceOracle = utils.toBeHex(2, 20);
  budget.gasLimit++;
  budget.unsignedTransactionSize++;
  expect((await pending).totalWei).toBe(10150n);
  expect(sent.mock.calls.map(([tx]) => tx.to)).toEqual([oracle, oracle]);
  expect(calls.map(({ name, args }) => [name, args[0]])).toEqual([
    ["getL1FeeUpperBound", 2000n],
    ["getOperatorFee", 1000n],
  ]);
});

it("rejects a fee model for the wrong fork or an oracle on an Ethereum profile before any RPC", async () => {
  const { rpc } = fixture(1);
  const send = vi.spyOn(rpc, "send");
  await expect(
    quoteNetworkFee(
      rpc,
      { chainId: 1n, model: "ethereum", gasPriceOracle: utils.toBeHex(1, 20) },
      request,
    ),
  ).rejects.toThrow("Unexpected gas price oracle");
  for (const chainId of [31338n, 999n])
    await expect(
      quoteNetworkFee(rpc, { chainId, model: "ethereum" }, request),
    ).rejects.toThrow("Unqualified network fee model");
  expect(send).not.toHaveBeenCalled();
});

it("requires the same numbered Ethereum block when confirming a fee estimate", async () => {
  const { rpc } = fixture(1);
  const profile = { chainId: 1n, model: "ethereum" as const };
  const block = { number: 1, hash: blockHash, timestamp: 1 };
  const read = vi.spyOn(rpc, "getBlock");
  for (const invalid of [
    null,
    { ...block, number: -1 },
    { ...block, number: 2 ** 53 },
    { ...block, hash: "0xab" },
    { ...block, timestamp: NaN },
    { ...block, timestamp: -1 },
  ]) {
    read.mockResolvedValueOnce(invalid);
    await expect(quoteNetworkFee(rpc, profile, request)).rejects.toThrow(
      "Fee block unavailable",
    );
  }
  for (const changed of [
    null,
    { ...block, number: 2 },
    { ...block, hash: null },
  ]) {
    read.mockResolvedValueOnce(block).mockResolvedValueOnce(changed);
    await expect(quoteNetworkFee(rpc, profile, request)).rejects.toThrow(
      "Fee block changed",
    );
  }
  read
    .mockResolvedValueOnce(block)
    .mockResolvedValueOnce({ ...block, hash: "0x" + "AB".repeat(32) });
  expect((await quoteNetworkFee(rpc, profile, request)).block).toEqual(block);
});
