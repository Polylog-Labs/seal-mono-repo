import { afterEach, expect, it, vi } from "vitest";
import * as utils from "ethers";
import { readNetworkGas } from "./network-gas";
import { parsePublicGas } from "../src/public-gas";
const now = Date.now();
const hash = "0x" + "ab".repeat(32);
const oracle = new utils.Interface([
  "function getL1FeeUpperBound(uint256) view returns(uint256)",
  "function getOperatorFee(uint256) view returns(uint256)",
]);
type Header = { number?: string; hash?: string; baseFeePerGas?: string };
function fixture(
  chainId: number,
  {
    old,
    gasPrice = "0x77359400", // 2 gwei
    latest,
    confirmed,
  }: {
    old?: boolean;
    gasPrice?: string;
    latest?: Header;
    confirmed?: Header;
  } = {},
) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, options: RequestInit) => {
      const { id, method, params } = JSON.parse(String(options.body));
      calls.push(method);
      let result;
      if (method === "eth_chainId") result = `0x${chainId.toString(16)}`;
      else if (method === "eth_gasPrice") result = gasPrice;
      else if (method === "eth_getBlockByNumber")
        result = {
          number: "0x64",
          hash,
          baseFeePerGas: "0x3b9aca00",
          ...(params[0] === "latest" ? latest : confirmed),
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
  fixture(1, { old: true });
  await expect(
    readNetworkGas("https://rpc.invalid", 1, new AbortController().signal),
  ).rejects.toThrow("Stale fee block");
  fixture(1, { confirmed: { hash: utils.ZeroHash } });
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

it("compares the block number and hash bytes on the final public gas read", async () => {
  const gas = () =>
    readNetworkGas("https://rpc.invalid", 1, new AbortController().signal);
  for (const number of ["0x0", "0x20000000000000"]) {
    fixture(1, { latest: { number } });
    await expect(gas()).rejects.toThrow("Stale fee block");
  }
  fixture(1, { confirmed: { number: "0x65" } });
  await expect(gas()).rejects.toThrow("Fee block changed");
  fixture(1, { confirmed: { hash: "0x" + "AB".repeat(32) } });
  expect((await gas()).blockNumber).toBe(100);
});

it("uses the base fee as a floor and requires a positive price", async () => {
  const gas = () =>
    readNetworkGas("https://rpc.invalid", 1, new AbortController().signal);
  fixture(1, { gasPrice: "0x1" });
  expect(await gas()).toMatchObject({
    gasPriceWei: "1000000000",
    priorityFeeWei: "0",
  });
  fixture(1, { gasPrice: "0x0", latest: { baseFeePerGas: undefined } });
  await expect(gas()).rejects.toThrow("Invalid gas price");
});

it("reports an unavailable HTTP endpoint before using its response", async () => {
  vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }));
  await expect(
    readNetworkGas("https://rpc.invalid", 1, new AbortController().signal),
  ).rejects.toThrow("Network fee RPC unavailable");
});
