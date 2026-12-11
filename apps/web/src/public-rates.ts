import type { Config, TokenSymbol } from "./types.js";
/** Aave v3 ReserveConfiguration bits. */
const ACTIVE = 1n << 56n;
const FROZEN = 1n << 57n;
const BORROWING = 1n << 58n;
const PAUSED = 1n << 60n;
const FLASH_LOANS = 1n << 63n;

/** Whether a reserve can be supplied and borrowed now, from its live configuration. */
function reserveFlags(configuration: bigint) {
  const usable =
    (configuration & ACTIVE) !== 0n &&
    (configuration & (FROZEN | PAUSED)) === 0n &&
    (configuration & FLASH_LOANS) !== 0n;
  return {
    canSupply: usable,
    canBorrow: usable && (configuration & BORROWING) !== 0n,
  };
}

export interface PublicRate {
  symbol: TokenSymbol;
  apr: number;
  /** Aave variable borrow APR as a fraction, before any SEAL yield fee. */
  borrowApr?: number;
  liquidationThreshold?: number;
  liquidationPenalty?: number;
  /** Aave loan-to-value as a fraction; 0 when the asset cannot back a borrow. */
  ltv?: number;
  /** The reserve can be supplied and flash-borrowed now. */
  canSupply?: boolean;
  /** The reserve can be borrowed and flash-borrowed now. */
  canBorrow?: boolean;
  fetchedAt: number;
}
const WORD = 64;
/** One JSON-RPC request for a fixed public query; the caller validates the result. */
async function publicRequest(
  rpcUrl: string,
  signal: AbortSignal,
  id: number,
  method: string,
  params: unknown[],
): Promise<unknown> {
  const response = await fetch(rpcUrl, {
    method: "POST",
    credentials: "omit",
    referrerPolicy: "no-referrer",
    signal,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  if (!response.ok)
    throw new Error("Supply rates are temporarily unavailable.");
  const body = await response.json();
  if (body?.error || body?.id !== id || !("result" in body))
    throw new Error("Invalid rate response.");
  return body.result;
}
/** Minimal JSON-RPC reader for fixed public queries; results must be hex. */
export function publicRpc(rpcUrl: string, signal: AbortSignal) {
  let id = 0;
  return async function rpc(method: string, params: unknown[]) {
    const result = await publicRequest(rpcUrl, signal, ++id, method, params);
    if (typeof result !== "string" || !/^0x[\da-f]+$/i.test(result))
      throw new Error("Invalid rate response.");
    return result;
  };
}
/** `eth_getLogs` for one fixed public filter. The caller validates each log. */
export async function publicLogs(
  rpcUrl: string,
  signal: AbortSignal,
  filter: {
    address: string;
    topics: string[];
    fromBlock: string;
    toBlock: string;
  },
): Promise<unknown[]> {
  const result = await publicRequest(rpcUrl, signal, 1, "eth_getLogs", [
    filter,
  ]);
  if (!Array.isArray(result)) throw new Error("Invalid log response.");
  return result;
}
// Aave V3 getReserveData(address): words 3 and 5 are the supply and variable borrow rates.
// Fixed read-only ABI: the preview never imports a signer or wallet SDK.
export async function readPublicRates(
  config: Config,
  signal: AbortSignal,
): Promise<PublicRate[]> {
  const rpc = publicRpc(config.rpcUrl, signal);
  if (!config.preview || config.local)
    throw new Error("Public preview configuration required.");
  const chain = await rpc("eth_chainId", []);
  if (BigInt(chain) !== BigInt(config.chainId))
    throw new Error("Unexpected rate network.");
  const block = await rpc("eth_blockNumber", []);
  const results = await Promise.allSettled(
    config.tokens.map(async (token) => {
      if (token.mode === "idle")
        return { symbol: token.symbol, apr: 0, fetchedAt: Date.now() };
      const data =
        "0x35ea6a75" + token.address.slice(2).toLowerCase().padStart(WORD, "0");
      const result = await rpc("eth_call", [
        { to: config.aavePool, data },
        block,
      ]);
      if (result.length < 2 + 5 * WORD || (result.length - 2) % WORD !== 0)
        throw new Error("Incomplete reserve data.");
      const ray = BigInt("0x" + result.slice(2 + WORD * 2, 2 + WORD * 3));
      const borrowRay = BigInt("0x" + result.slice(2 + WORD * 4, 2 + WORD * 5));
      const configuration = BigInt("0x" + result.slice(2, 2 + WORD));
      const ltvBps = Number(configuration & 65535n);
      const flags = reserveFlags(configuration);
      const thresholdBps = Number((configuration >> 16n) & 65535n);
      const bonusBps = Number((configuration >> 32n) & 65535n);
      if (ray >= 1n << 128n || borrowRay >= 1n << 128n)
        throw new Error("Invalid reserve rate.");
      return {
        symbol: token.symbol,
        apr: Number(ray) / 1e27,
        borrowApr: Number(borrowRay) / 1e27,
        ...(thresholdBps > 0 && bonusBps >= 10000
          ? {
              liquidationThreshold: thresholdBps / 10000,
              liquidationPenalty: bonusBps / 10000 - 1,
            }
          : {}),
        ...(ltvBps < 10000 ? { ltv: ltvBps / 10000 } : {}),
        canSupply: flags.canSupply,
        canBorrow: flags.canBorrow,
        fetchedAt: Date.now(),
      };
    }),
  );
  return results.flatMap((result) =>
    result.status === "fulfilled" ? [result.value] : [],
  );
}
