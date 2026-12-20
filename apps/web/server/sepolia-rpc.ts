import * as utils from "ethers";
import {
  isRpcReadHeadLag,
  retryRpcReadHeadLag,
} from "@seal-pool/sdk/rpc-retry";
import type { IncomingMessage, ServerResponse } from "node:http";

const MAX_BODY = 131072;
const address = /^0x[\da-f]{40}$/i;
const hash = /^0x[\da-f]{64}$/i;
const quantity = /^0x[\da-f]{1,64}$/i;
const block = (value: unknown) =>
  typeof value === "string" &&
  (/^(latest|pending|safe|finalized|earliest)$/.test(value) ||
    quantity.test(value));
export type RpcPolicy = {
  version: 1;
  chainId: 11155111;
  pool: string;
  poolCodeHash: string;
  deploymentBlock: number;
  checkpoint: number;
  checkpointHash: string;
  targets: string[];
};
/** No historical/default pool. A missing or malformed selected policy fails closed. */
export function parseRpcPolicy(encoded: string): RpcPolicy {
  const p = JSON.parse(encoded) as RpcPolicy;
  if (
    !p ||
    p.version !== 1 ||
    p.chainId !== 11155111 ||
    !address.test(p.pool) ||
    !hash.test(p.poolCodeHash) ||
    !hash.test(p.checkpointHash) ||
    !Number.isSafeInteger(p.deploymentBlock) ||
    p.deploymentBlock < 1 ||
    !Number.isSafeInteger(p.checkpoint) ||
    p.checkpoint < p.deploymentBlock ||
    !Array.isArray(p.targets) ||
    p.targets.length > 256 ||
    p.targets.some(
      (value) => typeof value !== "string" || !address.test(value),
    ) ||
    !p.targets.some((value) => value.toLowerCase() === p.pool.toLowerCase())
  )
    throw new Error("Invalid selected testnet RPC policy");
  return p;
}
type Query = {
  jsonrpc: "2.0";
  id: string | number;
  method: string;
  params: unknown[];
};
type Reply = {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: string };
};
const failure = (id: Reply["id"], code: number, message: string): Reply => ({
  jsonrpc: "2.0",
  id,
  error: { code, message },
});

/** Deliberately excludes signing, broadcasting, storage overrides and debug APIs. */
export function validRpcQuery(
  value: unknown,
  policy: RpcPolicy,
): value is Query {
  const targets = new Set(policy.targets.map((value) => value.toLowerCase()));
  const allowedTarget = (value: unknown) =>
    typeof value === "string" && targets.has(value.toLowerCase());
  if (!value || typeof value !== "object") return false;
  const q = value as Query;
  if (
    q.jsonrpc !== "2.0" ||
    !(
      Number.isSafeInteger(q.id) ||
      (typeof q.id === "string" && q.id.length <= 80)
    ) ||
    !Array.isArray(q.params)
  )
    return false;
  const p = q.params;
  switch (q.method) {
    case "eth_chainId":
    case "eth_blockNumber":
    case "eth_gasPrice":
    case "eth_maxPriorityFeePerGas":
    case "net_version":
      return p.length === 0;
    case "eth_getBlockByNumber":
      return p.length === 2 && block(p[0]) && typeof p[1] === "boolean";
    case "eth_getBlockByHash":
      return (
        p.length === 2 &&
        typeof p[0] === "string" &&
        hash.test(p[0]) &&
        typeof p[1] === "boolean"
      );
    case "eth_getTransactionByHash":
    case "eth_getTransactionReceipt":
      return p.length === 1 && typeof p[0] === "string" && hash.test(p[0]);
    case "eth_getCode":
      return p.length === 2 && allowedTarget(p[0]) && block(p[1]);
    case "eth_getBalance":
    case "eth_getTransactionCount":
      return (
        p.length === 2 &&
        typeof p[0] === "string" &&
        address.test(p[0]) &&
        block(p[1])
      );
    case "eth_call":
    case "eth_estimateGas": {
      if (
        p.length < 1 ||
        p.length > 2 ||
        (p.length === 2 && !block(p[1])) ||
        !p[0] ||
        typeof p[0] !== "object"
      )
        return false;
      const tx = p[0] as Record<string, unknown>;
      return (
        allowedTarget(tx.to) &&
        Object.entries(tx).every(([key, item]) => {
          if (key === "to" || key === "from")
            return typeof item === "string" && address.test(item);
          if (key === "data")
            return (
              typeof item === "string" &&
              /^0x(?:[\da-f]{2}){0,32000}$/i.test(item)
            );
          if (
            [
              "value",
              "gas",
              "gasPrice",
              "maxFeePerGas",
              "maxPriorityFeePerGas",
              "nonce",
              "type",
              "chainId",
            ].includes(key)
          )
            return (
              typeof item === "string" &&
              quantity.test(item) &&
              (key !== "gas" || BigInt(item) <= 15000000n)
            );
          return false;
        })
      );
    }
    case "eth_getLogs": {
      if (p.length !== 1 || !p[0] || typeof p[0] !== "object") return false;
      const filter = p[0] as Record<string, unknown>;
      if (
        !allowedTarget(filter.address) ||
        Object.keys(filter).some(
          (key) => !["address", "fromBlock", "toBlock", "topics"].includes(key),
        )
      )
        return false;
      if (
        typeof filter.fromBlock !== "string" ||
        typeof filter.toBlock !== "string" ||
        !quantity.test(filter.fromBlock) ||
        !quantity.test(filter.toBlock)
      )
        return false;
      const from = BigInt(filter.fromBlock),
        to = BigInt(filter.toBlock);
      if (
        from < BigInt(policy.deploymentBlock) ||
        to < from ||
        to - from >= 10000n
      )
        return false;
      return (
        filter.topics === undefined ||
        (Array.isArray(filter.topics) &&
          filter.topics.length <= 4 &&
          filter.topics.every(
            (topic) =>
              topic === null ||
              (typeof topic === "string" && hash.test(topic)) ||
              (Array.isArray(topic) &&
                topic.length <= 8 &&
                topic.every(
                  (item) => typeof item === "string" && hash.test(item),
                )),
          ))
      );
    }
    default:
      return false;
  }
}

export function createRpcGateway(
  urls: string[],
  fetcher: typeof fetch,
  pins: RpcPolicy,
) {
  pins = parseRpcPolicy(JSON.stringify(pins));
  urls = [...new Set(urls)];
  let preferred = 0;
  const cooldowns = new Map<string, number>();
  const qualified = new Map<
    string,
    { until: number; pending?: Promise<void> }
  >();
  async function request(url: string, q: Query): Promise<Reply> {
    const response = await fetcher(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(q),
      signal: AbortSignal.timeout(4000),
      redirect: "error",
    });
    if (!response.ok) throw new Error("RPC unavailable");
    const body = (await response.json()) as Reply;
    if (
      body.jsonrpc !== "2.0" ||
      body.id !== q.id ||
      (!("result" in body) && !body.error)
    )
      throw new Error("Invalid RPC response");
    return body;
  }
  async function qualify(url: string) {
    const prior = qualified.get(url);
    if (prior?.pending) return prior.pending;
    if (prior && prior.until > Date.now()) return;
    const state = { until: 0, pending: undefined as Promise<void> | undefined };
    state.pending = (async () => {
      const read = async (method: string, params: unknown[]) => {
        const result = await request(url, {
          jsonrpc: "2.0",
          id: `seal-${method}`,
          method,
          params,
        });
        if (result.error) throw new Error("RPC qualification failed");
        return result.result;
      };
      const [chain, checkpoint, code] = await Promise.all([
        read("eth_chainId", []),
        read("eth_getBlockByNumber", [
          utils.toQuantity(pins.checkpoint),
          false,
        ]),
        read("eth_getCode", [pins.pool, "latest"]),
      ]);
      if (
        Number(chain) !== pins.chainId ||
        (checkpoint as { hash?: string })?.hash?.toLowerCase() !==
          pins.checkpointHash ||
        typeof code !== "string" ||
        utils.keccak256(code) !== pins.poolCodeHash
      )
        throw new Error("RPC deployment identity mismatch");
      state.until = Date.now() + 30000;
    })().finally(() => {
      state.pending = undefined;
    });
    qualified.set(url, state);
    return state.pending;
  }
  return async (value: unknown): Promise<Reply> => {
    if (!validRpcQuery(value, pins))
      return failure(null, -32600, "Unsupported or invalid SEAL RPC request");
    const ordered = [...urls.slice(preferred), ...urls.slice(0, preferred)];
    const available = ordered.filter(
      (url) => (cooldowns.get(url) ?? 0) <= Date.now(),
    );
    for (const url of available.length ? available : ordered) {
      try {
        await qualify(url);
        const result = await retryRpcReadHeadLag(value.method, async () => {
          const reply = await request(url, value);
          if (isRpcReadHeadLag(value.method, reply.error)) throw reply.error;
          return reply;
        });
        if (result.error) {
          if (
            // An endpoint may serve headers while its event history is pruned.
            // Qualify the next provider before retrying the identical read.
            (result.error.code !== 3 &&
              !(
                typeof result.error.data === "string" &&
                /^0x[\da-f]*$/i.test(result.error.data)
              ) &&
              /^eth_(get\w+|call)$/.test(value.method) &&
              (result.error.code === 4444 ||
                /pruned history unavailable/i.test(result.error.message))) ||
            [429, -32005].includes(result.error.code) ||
            /rate limit|too many requests|timed? out|temporarily unavailable/i.test(
              result.error.message,
            )
          )
            throw new Error("Retryable upstream failure");
          preferred = urls.indexOf(url);
          // Provider messages can contain credential-bearing URLs. Keep only
          // recognized diagnostics and raw EVM revert bytes, never whole errors.
          const message = /insufficient funds/i.test(result.error.message)
            ? "Insufficient funds for network gas"
            : value.method === "eth_getLogs" &&
                /range|too many|limit|exceed|response size/i.test(
                  // Some servers say "invalid params" and name the limit in data.
                  `${result.error.message} ${result.error.data ?? ""}`,
                )
              ? "Block range too large"
              : "RPC request rejected";
          const data = result.error.data;
          return {
            ...failure(
              value.id,
              Number.isInteger(result.error.code) ? result.error.code : -32000,
              message,
            ),
            error: {
              code: Number.isInteger(result.error.code)
                ? result.error.code
                : -32000,
              message,
              ...(typeof data === "string" && /^0x[\da-f]{0,8192}$/i.test(data)
                ? { data }
                : {}),
            },
          };
        }
        preferred = urls.indexOf(url);
        cooldowns.delete(url);
        return { jsonrpc: "2.0", id: value.id, result: result.result };
      } catch {
        qualified.delete(url);
        cooldowns.set(url, Date.now() + 30_000);
        // Retry reads only, after independently qualifying the fallback.
      }
    }
    return failure(
      value.id,
      -32001,
      "Account network temporarily unavailable. Retry shortly.",
    );
  };
}

let active:
  | { url: string; policy: string; send: ReturnType<typeof createRpcGateway> }
  | undefined;
const limits = new Map<string, { until: number; count: number }>();
export default async function sepoliaRpcHandler(
  request: IncomingMessage & { body?: unknown },
  response: ServerResponse,
  selected?: { policy: string; rpcUrl: string },
) {
  response.setHeader("Content-Type", "application/json");
  response.setHeader("Cache-Control", "no-store");
  if (request.method !== "POST") {
    response.statusCode = 405;
    response.setHeader("Allow", "POST");
    response.end(JSON.stringify(failure(null, -32600, "POST required")));
    return;
  }
  try {
    let raw = "";
    if (request.body !== undefined)
      raw =
        typeof request.body === "string"
          ? request.body
          : JSON.stringify(request.body);
    else
      for await (const chunk of request) {
        raw += chunk.toString();
        if (Buffer.byteLength(raw) > MAX_BODY)
          throw new Error("Request too large");
      }
    if (Buffer.byteLength(raw) > MAX_BODY) throw new Error("Request too large");
    const encodedPolicy =
      process.env.SEAL_TESTNET_RPC_POLICY || selected?.policy;
    if (!encodedPolicy) {
      response.statusCode = 503;
      response.end(
        JSON.stringify(failure(null, -32001, "Select a testnet RPC policy")),
      );
      return;
    }
    const policy = parseRpcPolicy(encodedPolicy);
    const body: unknown = JSON.parse(raw);
    const queries = Array.isArray(body) ? body : [body];
    if (
      !queries.length ||
      queries.length > 24 ||
      queries.some((query) => !validRpcQuery(query, policy))
    )
      throw new Error("Invalid request");
    const now = Date.now();
    for (const [key, limit] of limits)
      if (limit.until <= now) limits.delete(key);
    // Ephemeral per-instance throttling; use Vercel Firewall for a global limit.
    const ip = String(
      request.headers["x-forwarded-for"] ||
        request.socket?.remoteAddress ||
        "unknown",
    )
      .split(",")[0]
      .trim();
    const limit = limits.get(ip) || { until: now + 60000, count: 0 };
    if (
      limit.count + queries.length > 1800 ||
      (!limits.has(ip) && limits.size >= 10000)
    ) {
      response.statusCode = 429;
      response.setHeader("Retry-After", "60");
      response.end(
        JSON.stringify(
          failure(null, -32005, "Too many requests. Retry shortly."),
        ),
      );
      return;
    }
    limit.count += queries.length;
    limits.set(ip, limit);
    const url = process.env.SEAL_TESTNET_RPC_URL || selected?.rpcUrl;
    if (!url || new URL(url).protocol !== "https:") {
      response.statusCode = 503;
      response.end(
        JSON.stringify(failure(null, -32001, "Account RPC is not configured")),
      );
      return;
    }
    if (active?.url !== url || active?.policy !== encodedPolicy)
      active = {
        url,
        policy: encodedPolicy,
        send: createRpcGateway(
          [
            url,
            "https://sepolia.gateway.tenderly.co",
            "https://ethereum-sepolia.publicnode.com",
            "https://ethereum-sepolia-rpc.publicnode.com",
          ],
          fetch,
          policy,
        ),
      };
    const replies = await Promise.all(queries.map(active.send));
    response.end(JSON.stringify(Array.isArray(body) ? replies : replies[0]));
  } catch {
    response.statusCode = 400;
    response.end(
      JSON.stringify(failure(null, -32600, "Invalid SEAL RPC request")),
    );
  }
}
