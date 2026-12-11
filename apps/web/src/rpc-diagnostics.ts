import { en } from "../../shared/i18n/core";
import type { Config } from "./types";
import { normalizeRpcUrl } from "./rpc-preferences";

/** A browser-side probe, never sent through SEAL or to fallback providers.
 * Error messages deliberately exclude endpoint URLs and API keys. */
export async function testRpcConnection(
  config: Config,
  endpoint: string,
  signal: AbortSignal,
  request: typeof fetch = fetch,
) {
  const url = normalizeRpcUrl(endpoint, config);
  const started = performance.now();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
  let id = 0;
  async function rpc(method: string, params: unknown[]): Promise<any> {
    const requestId = ++id;
    let response: Response;
    try {
      response = await request(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }),
        signal: deadline,
        credentials: "omit",
        referrerPolicy: "no-referrer",
        redirect: "error",
        cache: "no-store",
      });
    } catch {
      throw new Error(
        deadline.aborted
          ? en("Connection test timed out or was cancelled.")
          : en(
              "Could not reach this RPC. Check the URL and browser access (CORS); local nodes may also need local-network permission.",
            ),
      );
    }
    if (!response.ok)
      throw new Error(
        `RPC returned HTTP ${response.status}. Check access and rate limits.`,
      );
    let reply;
    try {
      reply = await response.json();
    } catch {
      throw new Error("RPC returned an unreadable response.");
    }
    if (
      reply?.jsonrpc !== "2.0" ||
      reply.id !== requestId ||
      reply.error ||
      !("result" in reply)
    )
      throw new Error(
        `RPC could not complete ${method}. Check that this endpoint supports Ethereum JSON-RPC and historical reads.`,
      );
    return reply.result;
  }
  const quantity = (value: unknown): number => {
    if (
      typeof value !== "string" ||
      !/^0x[\da-f]+$/i.test(value) ||
      !Number.isSafeInteger(Number(value))
    )
      throw new Error("RPC returned invalid network data.");
    return Number(value);
  };
  // Identify the network before sending deployment addresses to the endpoint.
  if (quantity(await rpc("eth_chainId", [])) !== config.chainId)
    throw new Error(
      `Wrong network. This RPC must serve ${config.chainName} (chain ${config.chainId}).`,
    );
  const headStart = performance.now();
  const head = await rpc("eth_getBlockByNumber", ["latest", false]);
  const latencyMs = Math.round(performance.now() - headStart);
  const block = quantity(head?.number);
  const timestamp = quantity(head?.timestamp);
  if (!/^0x[\da-f]{64}$/i.test(head?.hash))
    throw new Error("RPC returned an invalid block hash.");
  const maxAge =
    config.rpcPolicy?.maxHeadAgeSeconds ?? (config.local ? 0 : 180);
  if (maxAge && Math.abs(Date.now() / 1000 - timestamp) > maxAge)
    throw new Error(
      "This RPC is behind or has an invalid clock. Choose a node synced to the current chain.",
    );
  const checkpoint =
    config.rpcPolicy?.checkpoint ??
    (config.fork && {
      number: config.fork.blockNumber,
      hash: config.fork.blockHash,
    });
  if (checkpoint) {
    const anchor = await rpc("eth_getBlockByNumber", [
      `0x${checkpoint.number.toString(16)}`,
      false,
    ]);
    if (
      quantity(anchor?.number) !== checkpoint.number ||
      anchor?.hash?.toLowerCase() !== checkpoint.hash.toLowerCase()
    )
      throw new Error(
        "RPC does not match this deployment’s pinned chain history.",
      );
  }
  const at = `0x${block.toString(16)}`;
  const [code, logs] = await Promise.all([
    rpc("eth_getCode", [config.pool, at]),
    rpc("eth_getLogs", [{ address: config.pool, fromBlock: at, toBlock: at }]),
  ]);
  if (typeof code !== "string" || !/^0x(?:[\da-f]{2})+$/i.test(code))
    throw new Error(
      "SEAL is missing on this RPC. A test fork must contain the selected deployment.",
    );
  if (!Array.isArray(logs))
    throw new Error("RPC returned invalid event history.");
  signal.throwIfAborted();
  return { block, latencyMs, totalMs: Math.round(performance.now() - started) };
}
