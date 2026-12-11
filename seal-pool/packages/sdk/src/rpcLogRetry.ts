/** A load-balanced RPC can expose a header before its log reader sees it.
 * Retry the identical filter; never clamp its end or substitute `latest`. */
export function isRpcLogHeadLag(method: string, error: unknown): boolean {
  if (method !== "eth_getLogs" || !error || typeof error !== "object")
    return false;
  // A provider such as ethers' wraps the endpoint's JSON-RPC error: `error`, or `info.error`.
  const wrapped = error as { error?: unknown; info?: { error?: unknown } };
  return [error, wrapped.error, wrapped.info?.error].some(isHeadLagReply);
}

function isHeadLagReply(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const reply = error as { message?: unknown; code?: unknown; data?: unknown };
  return (
    reply.code !== 3 &&
    !(typeof reply.data === "string" && /^0x[\da-f]*$/i.test(reply.data)) &&
    typeof reply.message === "string" &&
    /^block range extends beyond current head block(?::|$)/i.test(reply.message)
  );
}

/** Only this transient log-reader race gets same-endpoint retries. Reverts,
 * invalid filters, other failures and all writes retain their existing policy. */
export async function retryRpcLogHeadLag<T>(
  method: string,
  read: () => Promise<T>,
): Promise<T> {
  const delays = [250, 750];
  for (let attempt = 0; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      if (!isRpcLogHeadLag(method, error) || attempt === delays.length)
        throw error;
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
}
