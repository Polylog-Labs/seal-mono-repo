import { dateLocale, en } from "../../shared/i18n/core";
import { errorText, RELAYER_DOWN, relayerUnreachable } from "./errors";

/** A missing reply is not evidence that the maker did not settle. Once the
 * leg may have left this device, never suggest retrying on another route. */
export function makerFailureText(
  error: unknown,
  maySettle: boolean,
  deadline?: number,
): string {
  if (maySettle) {
    if (!deadline || deadline <= Date.now() / 1000)
      return en(
        "We couldn’t confirm the swap. Refresh your account and check your balance before trading again.",
      );
    const until = new Date(deadline * 1000).toLocaleTimeString(dateLocale(), {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    return en`We couldn’t confirm the swap. It may still settle. Your notes stay reserved until ${until}. Refresh your account and check your balance before trading again.`;
  }
  const reason = relayerUnreachable(error) ? RELAYER_DOWN : errorText(error);
  return en`The maker didn’t settle, so nothing was traded. ${reason} Your notes are free again.`;
}
