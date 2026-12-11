import { expect, it, vi } from "vitest";
import * as utils from "ethers";
import { quoteNetworkFee } from "../src/networkFee.js";
import type { NetworkFeeRpc } from "../src/networkFee.js";

function fixture(chainId: number) {
  const abi = new utils.Interface([
    "function getL1Fee(bytes) view returns(uint256)",
    "function getL1FeeUpperBound(uint256) view returns(uint256)",
    "function getOperatorFee(uint256) view returns(uint256)",
  ]);
  const calls: { name: string; args: utils.Result }[] = [];
  const rpc: NetworkFeeRpc = {
    send: async () => chainId.toString(),
    getBlock: async () => ({ number: 1, hash: "same", timestamp: 1 }),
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
    hash: tag === "latest" ? "before" : "after",
    timestamp: 1,
  }));
  await expect(quoteNetworkFee(f.rpc, profile, request)).rejects.toThrow(
    /changed/,
  );
});
