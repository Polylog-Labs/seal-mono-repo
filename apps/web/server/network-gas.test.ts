import { afterEach, expect, it, vi } from "vitest";
import * as utils from "ethers";
import { readNetworkGas } from "./network-gas";
import { parsePublicGas } from "../src/public-gas";
const now = Date.now();
const hash = "0x" + "12".repeat(32);
const oracle = new utils.Interface([
  "function getL1FeeUpperBound(uint256) view returns(uint256)",
  "function getOperatorFee(uint256) view returns(uint256)",
]);
function fixture(chainId: number, reorg = false, old = false) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, options: RequestInit) => {
      const { id, method, params } = JSON.parse(String(options.body));
      calls.push(method);
      let result;
      if (method === "eth_chainId") result = `0x${chainId.toString(16)}`;
      else if (method === "eth_gasPrice")
        result = "0x77359400"; // 2 gwei
      else if (method === "eth_getBlockByNumber")
        result = {
          number: "0x64",
          hash: reorg && params[0] !== "latest" ? "0x" + "34".repeat(32) : hash,
          baseFeePerGas: "0x3b9aca00",
          timestamp: `0x${Math.floor((now - (old ? 600_000 : 0)) / 1000).toString(16)}`,
        };
      else if (method === "eth_call") {
        expect(params[1]).toBe("0x64");
        expect(params[0].to).toBe("0x420000000000000000000000000000000000000F");
        const parsed = oracle.parseTransaction(params[0])!;
        result = oracle.encodeFunctionResult(parsed.name, [
          parsed.name === "getL1FeeUpperBound" ? 1000 : 500,
        ]);
      } else throw new Error("Unexpected RPC");
      return Response.json({ jsonrpc: "2.0", id, result });
    }),
  );
  return calls;
}
afterEach(() => vi.unstubAllGlobals());
it.each([1, 8453])(
  "prices the hash-based planning budgets at current network gas, including L2 charges (%i)",
  async (chainId) => {
    const calls = fixture(chainId);
    const gas = await readNetworkGas(
      "https://rpc.invalid",
      chainId,
      new AbortController().signal,
    );
    const cost = gas.costs[`${chainId}:deposit:*:*`];
    expect(BigInt(cost.executionWei)).toBe(400_000n * 2_000_000_000n);
    expect(BigInt(cost.totalWei) - BigInt(cost.executionWei)).toBe(
      chainId === 1 ? 0n : 1500n,
    );
    expect(gas.priorityFeeWei).toBe("1000000000");
    expect(parsePublicGas(gas, chainId)).toEqual(gas);
    expect(calls.every((method) => !/send|sign|account/i.test(method))).toBe(
      true,
    );
    expect(
      parsePublicGas({ ...gas, gasPriceWei: "1" }, chainId),
    ).toBeUndefined();
    expect(
      parsePublicGas(gas, chainId, gas.fetchedAt + 300000),
    ).toBeUndefined();
    expect(parsePublicGas(gas, chainId === 1 ? 8453 : 1)).toBeUndefined();
  },
);
it("rejects wrong-chain, stale and reorganized pricing", async () => {
  fixture(8453);
  await expect(
    readNetworkGas("https://rpc.invalid", 1, new AbortController().signal),
  ).rejects.toThrow("Wrong fee network");
  fixture(1, false, true);
  await expect(
    readNetworkGas("https://rpc.invalid", 1, new AbortController().signal),
  ).rejects.toThrow("Stale fee block");
  fixture(1, true);
  await expect(
    readNetworkGas("https://rpc.invalid", 1, new AbortController().signal),
  ).rejects.toThrow("Fee block changed");
});
it("fails rather than silently omitting an unavailable Base oracle charge", async () => {
  fixture(8453);
  const normal = fetch;
  vi.stubGlobal("fetch", (url: string, options: RequestInit) =>
    JSON.parse(String(options.body)).method === "eth_call"
      ? Promise.resolve(Response.json({ error: { code: -1 } }))
      : normal(url, options),
  );
  await expect(
    readNetworkGas("https://rpc.invalid", 8453, new AbortController().signal),
  ).rejects.toThrow("Invalid fee response");
});
