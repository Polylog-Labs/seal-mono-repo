/** The header can reach one backend before another can read its state or
 * logs. Retry the identical read, never change a block tag or replay a write. */
export function isRpcReadHeadLag(method: string, error: unknown): boolean {
  if (
    !/^eth_(?:call|getLogs|getBlockByNumber|getBlockByHash|getBalance|getCode|getStorageAt|getTransactionCount)$/.test(
      method,
    ) ||
    !error ||
    typeof error !== "object"
  )
    return false;
  // A provider such as ethers' wraps the endpoint's JSON-RPC error: `error`, or `info.error`.
  const wrapped = error as { error?: unknown; info?: { error?: unknown } };
  return [error, wrapped.error, wrapped.info?.error].some((reply) =>
    isHeadLagReply(method, reply),
  );
}

function isHeadLagReply(method: string, error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const reply = error as { message?: unknown; code?: unknown; data?: unknown };
  return (
    reply.code !== 3 &&
    !(typeof reply.data === "string" && /^0x[\da-f]*$/i.test(reply.data)) &&
    typeof reply.message === "string" &&
    ((method === "eth_getLogs" &&
      /^block range extends beyond current head block(?::|$)/i.test(
        reply.message,
      )) ||
      /^(?:block|header) not found(?::\s*(?:0x[\da-f]+|\d+))?$/i.test(
        reply.message.trim(),
      ))
  );
}

/** Reverts, invalid requests, other failures and writes keep their existing policy. */
export async function retryRpcReadHeadLag<T>(
  method: string,
  read: () => Promise<T>,
): Promise<T> {
  const delays = [250, 750];
  for (let attempt = 0; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      if (!isRpcReadHeadLag(method, error) || attempt === delays.length)
        throw error;
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
}

/** Log-only entry points retained for consumers of @seal-pool/sdk/rpc-retry. */
export function isRpcLogHeadLag(method: string, error: unknown) {
  return method === "eth_getLogs" && isRpcReadHeadLag(method, error);
}

export async function retryRpcLogHeadLag<T>(
  method: string,
  read: () => Promise<T>,
) {
  return method === "eth_getLogs" ? retryRpcReadHeadLag(method, read) : read();
}
