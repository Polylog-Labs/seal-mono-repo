import { quoteNetworkFee } from "@seal-pool/sdk/network-fees";
import {
  actionBenchmark,
  actionBenchmarks,
  type BenchmarkAction,
} from "../../shared/action-gas.js";
import type { PublicGas } from "../src/public-gas.js";

/** Public chain data only. No wallet, pool account or user amount is queried. */
export async function readNetworkGas(
  url: string,
  chainId: number,
  signal: AbortSignal,
): Promise<PublicGas> {
  let id = 0;
  async function rpc(method: string, params: unknown[]) {
    const requestId = ++id;
    const response = await fetch(url, {
      method: "POST",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }),
    });
    if (!response.ok) throw new Error("Network fee RPC unavailable");
    const body = await response.json();
    if (body.id !== requestId || body.error || body.result == null)
      throw new Error("Invalid fee response");
    return body.result;
  }
  if (BigInt(await rpc("eth_chainId", [])) !== BigInt(chainId))
    throw new Error("Wrong fee network");
  const [raw, gasPrice] = await Promise.all([
    rpc("eth_getBlockByNumber", ["latest", false]),
    rpc("eth_gasPrice", []),
  ]);
  const block = {
    number: Number(BigInt(raw.number)),
    hash: raw.hash as string,
    timestamp: Number(BigInt(raw.timestamp)),
  };
  if (
    !Number.isSafeInteger(block.number) ||
    block.number <= 0 ||
    typeof block.hash !== "string" ||
    !/^0x[0-9a-f]{64}$/i.test(block.hash) ||
    Date.now() / 1000 - block.timestamp > 300 ||
    block.timestamp > Date.now() / 1000 + 30
  )
    throw new Error("Stale fee block");
  const base = BigInt(raw.baseFeePerGas ?? "0x0");
  const market = BigInt(gasPrice);
  const price = market > base ? market : base;
  if (price <= 0n) throw new Error("Invalid gas price");
  const provider = {
    send: async () => `0x${chainId.toString(16)}`,
    getBlock: async () => block,
    call: async (tx: { to: string; data: string }) =>
      rpc("eth_call", [tx, raw.number]) as Promise<string>,
  };
  const profile =
    chainId === 8453
      ? {
          chainId: 8453n,
          model: "op-stack" as const,
          gasPriceOracle: "0x420000000000000000000000000000000000000F",
        }
      : { chainId: 1n, model: "ethereum" as const };
  const costs: PublicGas["costs"] = {};
  await Promise.all(
    actionBenchmarks
      .filter((row) => row.chainId === chainId)
      .map(async (row) => {
        const benchmark = actionBenchmark(
          chainId,
          row.action as BenchmarkAction,
          row.token,
          row.to,
        )!;
        const quote = await quoteNetworkFee(provider, profile, {
          gasLimit: BigInt(benchmark.gas),
          maxFeePerGas: price,
          unsignedTransactionSize: row.bytes,
        });
        costs[row.id] = {
          executionWei: quote.executionWei.toString(),
          l1DataWei: quote.l1DataWei.toString(),
          operatorWei: quote.operatorWei.toString(),
          totalWei: quote.totalWei.toString(),
        };
      }),
  );
  const confirmed = await rpc("eth_getBlockByNumber", [raw.number, false]);
  if (
    typeof confirmed.number !== "string" ||
    BigInt(confirmed.number) !== BigInt(block.number) ||
    typeof confirmed.hash !== "string" ||
    confirmed.hash.toLowerCase() !== block.hash.toLowerCase()
  )
    throw new Error("Fee block changed");
  return {
    chainId,
    fetchedAt: Date.now(),
    blockNumber: block.number,
    gasPriceWei: price.toString(),
    baseFeeWei: base.toString(),
    priorityFeeWei: (price - base).toString(),
    costs,
  };
}
