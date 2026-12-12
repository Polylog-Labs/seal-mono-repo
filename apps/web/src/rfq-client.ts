import { dateLocale, en } from "../../shared/i18n/core";
import { errorText, RELAYER_DOWN, relayerUnreachable } from "./errors";

/**
 * Why a private-quote trade did not settle, and where the notes stand: free again,
 * or reserved until the trade's deadline (unix seconds) because the maker
 * holds a proved leg it could still pair.
 */
export function makerFailureText(
  error: unknown,
  reserved: boolean,
  deadline?: number,
): string {
  // The wait for the maker ends at the trade's deadline (AbortSignal.timeout): that is the maker
  // not sending its side, never an outage of the relayer or the RPC.
  const { name, message } = (error ?? {}) as {
    name?: string;
    message?: string;
  };
  const late = name === "TimeoutError" || /\btimed out\b/i.test(message ?? "");
  const reason = late
    ? en("It didn’t send its side in time.")
    : relayerUnreachable(error)
      ? RELAYER_DOWN
      : errorText(error);
  const until = deadline
    ? new Date(deadline * 1000).toLocaleTimeString(dateLocale(), {
        hour: "2-digit",
        minute: "2-digit",
      })
    : en("the trade’s deadline");
  return reserved
    ? en`The maker didn’t settle, so nothing was traded. ${reason} Your notes stay reserved until ${until}, in case the maker settles late.`
    : en`The maker didn’t settle, so nothing was traded. ${reason} Your notes are free again.`;
}
