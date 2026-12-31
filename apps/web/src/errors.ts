import { en } from "../../shared/i18n/core";
import { isRpcReadHeadLag } from "@seal-pool/sdk/rpc-retry";
import { safeErrorMessage, walletRejection } from "./wallet-errors";
import { IntentServiceRequestError } from "./relay-queue";
import { contractErrorText } from "./contract-errors";
import { WalletForkMismatchError } from "./rpc";
import { ProofOutOfMemory, ProofWorkerUnavailable } from "./stark-prover";
import { sealErrorText } from "./seal-errors";

/** Ethers can wrap RPC outages as CALL_EXCEPTION with empty revert data. */
function rpcFailure(error: unknown) {
  const visited = new Set<unknown>();
  let interrupted = false;
  let connection = false;
  let pruned = false;
  function read(value: unknown, depth = 0) {
    if (!value || typeof value !== "object" || depth > 6 || visited.has(value))
      return;
    visited.add(value);
    const fields = value as Record<string, unknown>;
    const message = [fields.message, fields.reason]
      .filter((text): text is string => typeof text === "string")
      .join(" ");
    if (isRpcReadHeadLag("eth_getLogs", value)) interrupted = true;
    if (
      (value instanceof TypeError && /^Load failed$/i.test(message)) ||
      /failed to fetch|network request failed/i.test(message)
    )
      connection = true;
    if (fields.code === 4444 || /pruned history unavailable/i.test(message))
      pruned = true;
    if (
      /BlockOutOfRangeError|historical state.*unavailable|missing trie node/i.test(
        message,
      )
    )
      interrupted = true;
    if (
      [
        "TIMEOUT",
        "NETWORK_ERROR",
        "ECONNRESET",
        "ECONNREFUSED",
        "ETIMEDOUT",
        "ECONNABORTED",
      ].includes(String(fields.code)) ||
      [429, 502, 503, 504].includes(Number(fields.status)) ||
      /timed? out|timeout|rate limit|too many requests/i.test(message)
    )
      interrupted = true;
    // Never inspect transaction calldata, request bodies, or other private data.
    for (const key of ["error", "cause", "originalError"])
      read(fields[key], depth + 1);
    if (typeof fields.body === "string" && fields.body.length < 262144) {
      try {
        read(JSON.parse(fields.body).error, depth + 1);
      } catch {
        /* Not JSON. */
      }
    }
  }
  read(error);
  if (pruned) return "pruned";
  if (connection) return "connection";
  if (interrupted) return "interrupted";
}

/** Only used for the read-only balance refresh, never transaction submission: every chain server
 * failed or refused the read. A contract's revert is an answer. */
export function chainReadFailed(error: unknown) {
  if (rpcFailure(error)) return true;
  const { code, message = "" } = (error ?? {}) as {
    code?: unknown;
    message?: string;
  };
  return (
    code === "SERVER_ERROR" ||
    /^No configured RPC passed/.test(message) ||
    (typeof code === "number" && code !== 3 && !/revert/i.test(message))
  );
}

/** No fallback can help: the person's own RPC lacks the history (Settings names the remedy). */
export function historyPruned(error: unknown) {
  return rpcFailure(error) === "pruned";
}

/** The balance sync stopped because this device has no internet. */
export class OfflineError extends Error {
  constructor(cause?: unknown) {
    super(en("You’re offline. SEAL will update when you’re back online."), {
      cause,
    });
    this.name = "OfflineError";
  }
}
/** The internet works, but every chain server failed twice. */
export class RpcsUnavailableError extends Error {
  constructor(cause?: unknown) {
    super(
      en("Ethereum RPCs are currently unavailable. SEAL will keep trying."),
      { cause },
    );
    this.name = "RpcsUnavailableError";
  }
}

function rpcFailureText(error: unknown): string | undefined {
  const failure = rpcFailure(error);
  if (failure === "pruned")
    return en(
      "Your RPC no longer keeps the pool’s older history, so your account couldn’t sync. Try again in a moment, or choose an RPC with full history in Settings → RPC connection.",
    );
  if (failure && typeof navigator !== "undefined" && navigator.onLine === false)
    return en(
      "You’re offline. Reconnect and try again. If you submitted a transaction, check its status before retrying.",
    );
  if (
    failure ||
    /^No configured RPC passed/.test(
      (error as { message?: string } | undefined)?.message ?? "",
    )
  )
    return en(
      "Ethereum RPCs are currently unavailable. Try again in a moment. If you submitted a transaction, check its status before retrying.",
    );
}

/** The intent service did not answer: say so, instead of blaming the RPC. */
export const RELAYER_DOWN = en(
  "The intent service isn’t responding. It may be down or restarting; try again in a few minutes. If you already submitted something, check its status before retrying.",
);
export class RelayerDownError extends Error {
  constructor() {
    super(RELAYER_DOWN);
    this.name = "RelayerDownError";
  }
}
/** The relayer holds the proof whatever it answered, so a refusal is not the end of the action. */
export class RelayerRefusedError extends Error {
  constructor(cause: unknown) {
    super(
      en(
        "The relayer refused this action, but could still settle it until it expires. Its funds stay held until then, so don’t send it again yet.",
      ),
      { cause },
    );
    this.name = "RelayerRefusedError";
  }
}
/**
 * An action the relayer would send, while it can't be reached and no wallet is connected to send
 * it instead: the request panel shows both ways on (RelayerDownNotice.tsx).
 */
export const RELAYER_UNREACHABLE = en(
  "The relayer couldn’t be reached. You can connect a wallet to submit this transaction yourself and pay the network fee in ETH, or wait until the relayer is back online.",
);
export class RelayerUnreachableError extends Error {
  constructor() {
    super(RELAYER_UNREACHABLE);
    this.name = "RelayerUnreachableError";
  }
}
/** Network failures, timeouts and gateway errors from the intent service. */
export function relayerUnreachable(error: unknown) {
  const { name, status } = (error ?? {}) as { name?: string; status?: number };
  return (
    error instanceof TypeError ||
    name === "AbortError" ||
    name === "TimeoutError" ||
    status === 502 ||
    status === 504
  );
}
/** Run a call to the intent service, turning "no answer" into a clear error. */
export async function viaRelayer<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (relayerUnreachable(error)) throw new RelayerDownError();
    throw error;
  }
}

/** Only for unsigned fee reads. Never replay a proof, order or payment authorization. */
export async function readRelayQuote<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    // The relay client uses httpStatus and the market client uses status.
    const { httpStatus, status, message, name } = (error ?? {}) as {
      httpStatus?: number;
      status?: number;
      message?: string;
      name?: string;
    };
    const code = httpStatus ?? status;
    const temporary =
      code === 502 ||
      code === 503 ||
      code === 504 ||
      (code === 422 && message === "Quote unavailable") ||
      name === "TimeoutError" ||
      (error instanceof TypeError && code === undefined);
    if (!temporary || name === "AbortError") throw error;
    // Give the worker a chance to observe the next Base block. The SDK
    // already handles 429 and Retry-After within the original request.
    await new Promise((resolve) => setTimeout(resolve, 400));
    return viaRelayer(read);
  }
}

export function errorText(error: unknown): string {
  const declined = walletRejection(error);
  if (declined) return declined;
  if (error instanceof OfflineError) return error.message;
  if (error instanceof RpcsUnavailableError) return error.message;
  if (error instanceof RelayerDownError) return error.message;
  if (error instanceof RelayerRefusedError) return error.message;
  if (error instanceof RelayerUnreachableError) return error.message;
  if (error instanceof IntentServiceRequestError) return error.message;
  if (error instanceof WalletForkMismatchError) return error.message;
  if (error instanceof ProofWorkerUnavailable) return error.message;
  if (error instanceof ProofOutOfMemory) return error.message;
  const sealText = sealErrorText(error);
  if (sealText) return sealText;
  const e = (error || {}) as {
    reason?: string;
    message?: string;
    status?: number;
    body?: { error?: unknown; minimumUsd?: unknown };
    code?: string | number;
    data?: unknown;
    error?: { data?: unknown };
    receipt?: { status?: number };
  };
  if (e.status === 422 && e.body?.error === "intent_too_small") {
    const minimum = e.body.minimumUsd;
    return typeof minimum === "string" && /^[1-9]\d{0,13}$/.test(minimum)
      ? en`This relayer currently requires an order of at least $${minimum} for this pair.`
      : en("This order is below the relayer’s minimum for this pair.");
  }
  if (typeof e.code === "string" && e.code.startsWith("SEAL_TX_"))
    return e.message || en("Checking transaction status…");
  if (
    Number(e.code) === 4100 ||
    Number((e.error as { code?: number })?.code) === 4100
  )
    return en(
      "Your wallet has not authorized this account on the selected network. Reconnect the account in your wallet, then review the transaction again.",
    );
  if (e.code === -32002)
    return en(
      "A request is already waiting in your wallet. Open your wallet to approve or decline it.",
    );
  if (e.code === "INSUFFICIENT_FUNDS")
    return en(
      "Your wallet needs more ETH on this network to pay gas. Add ETH and try again.",
    );
  if (e.code === "NONCE_EXPIRED" || e.code === "REPLACEMENT_UNDERPRICED")
    return en(
      "Your wallet's transaction number is already in use. Check pending transactions in your wallet before trying again.",
    );
  if (e.code === "TRANSACTION_REPLACED" || e.reason === "replaced")
    return en(
      "This transaction was replaced in your wallet. Check its confirmed status before trying again.",
    );
  const rejection = contractErrorText(error);
  if (rejection && e.receipt?.status !== 0) return rejection;
  const rpcFailure = e.receipt?.status !== 0 && rpcFailureText(error);
  if (rpcFailure) return rpcFailure;
  if (
    e.code === "CALL_EXCEPTION" ||
    e.code === "UNPREDICTABLE_GAS_LIMIT" ||
    /execution reverted/i.test(e.reason || e.message || "")
  )
    return e.receipt?.status === 0
      ? en(
          "The transaction failed onchain. Its changes were reverted, but network gas was charged. Check its status before retrying.",
        )
      : en(
          "The contract rejected this request. Refresh your account and review the asset's availability before trying again.",
        );
  if (["NETWORK_ERROR", "SERVER_ERROR", "TIMEOUT"].includes(String(e.code)))
    return en(
      "The network connection was interrupted. Check the transaction status before trying again.",
    );
  return safeErrorMessage(
    e.reason || e.message,
    en(
      "Something went wrong. Refresh your account and check transaction status before trying again.",
    ),
  );
}
