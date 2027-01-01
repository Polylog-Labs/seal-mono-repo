// Also used by the Node margin fork test. Keep browser dependencies out of this module.
import { en } from "../../shared/i18n/core.ts";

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
