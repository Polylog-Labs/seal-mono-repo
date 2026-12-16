import { FetchRequest } from "ethers";

export class RpcResponseError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(error: { message: string; code: number; data?: unknown }) {
    super(error.message);
    this.code = error.code;
    this.data = error.data;
  }
}

const reads =
  /^(eth_(chainId|blockNumber|call|gasPrice|feeHistory|maxPriorityFeePerGas|get\w+)|net_version|web3_clientVersion)$/;
type Pending = {
  payload: { jsonrpc: string; id: number; method: string; params: unknown[] };
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
};

/** The browser transport's timeout ends at the response headers. Bound the
 * body as well, so a stalled read releases its slot and can fail over. */
async function readBatch(request: FetchRequest) {
  // Let the guarded provider choose a fallback on HTTP 429 instead of waiting
  // through an endpoint's Retry-After delay.
  request.retryFunc = async () => false;
  const pending = request.send();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error("RPC read timed out"));
          request.cancel();
        }, request.timeout);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Small read batches only. Endpoint qualification and retry policy belong to the caller. */
export function boundedRpcTransport(
  timeoutMs: number,
  readTimeoutMs = timeoutMs,
) {
  if (!Number.isSafeInteger(readTimeoutMs) || readTimeoutMs < 1)
    throw new Error("Invalid RPC read timeout");
  let id = 0;
  const queues = new Map<string, Pending[]>();
  async function flush(url: string, batch: Pending[]) {
    try {
      const request = new FetchRequest(url);
      // Keep the normal budget for writes and larger history queries. A short read can
      // fail over sooner without changing the deadline for a signed transaction.
      const read = reads.test(batch[0].payload.method);
      const history = batch.some(
        ({ payload }) => payload.method === "eth_getLogs",
      );
      request.timeout =
        read && !history ? Math.min(readTimeoutMs, timeoutMs) : timeoutMs;
      request.body = JSON.stringify(
        batch.length === 1
          ? batch[0].payload
          : batch.map((item) => item.payload),
      );
      request.setHeader("Content-Type", "application/json");
      const reply = await (read ? readBatch(request) : request.send());
      reply.assertOk();
      const responses = Array.isArray(reply.bodyJson)
        ? reply.bodyJson
        : [reply.bodyJson];
      const results = new Map(
        responses.map((response: any) => [response?.id, response]),
      );
      if (
        responses.length !== batch.length ||
        results.size !== batch.length ||
        batch.some((item) => {
          const response = results.get(item.payload.id);
          return (
            response?.jsonrpc !== "2.0" ||
            !("result" in response || "error" in response)
          );
        })
      )
        throw new Error("Mismatched RPC response");
      for (const item of batch) {
        const response = results.get(item.payload.id)!;
        if (response.error) item.reject(new RpcResponseError(response.error));
        else item.resolve(response.result);
      }
    } catch (error) {
      for (const item of batch) item.reject(error);
    }
  }
  return (url: string, method: string, params: unknown[]): Promise<any> =>
    new Promise((resolve, reject) => {
      const item: Pending = {
        payload: { jsonrpc: "2.0", id: ++id, method, params },
        resolve,
        reject,
      };
      if (!reads.test(method)) {
        void flush(url, [item]);
        return;
      }
      let queue = queues.get(url);
      if (!queue) {
        queue = [];
        queues.set(url, queue);
        const current = queue;
        setTimeout(() => {
          if (queues.get(url) === current) queues.delete(url);
          if (current.length) void flush(url, current.splice(0));
        }, 3);
      }
      queue.push(item);
      if (queue.length === 8) {
        queues.delete(url);
        void flush(url, queue.splice(0));
      }
    });
}
