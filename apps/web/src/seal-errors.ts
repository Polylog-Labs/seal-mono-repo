/**
 * What the hash-based pool's own failures say to a person, and what each offers to do next.
 * Errors stay English (`en`) and are shown with `say`.
 */
import {
  FalseRateError,
  InsufficientSharesError,
  NeedsConsolidationError,
  RelayFeeRoseError,
} from "@seal-pool/sdk/stark";
import { en } from "../../shared/i18n/core";

export const NEEDS_CONSOLIDATION = en(
  "No two of your notes hold this amount. Combine your notes into one first, then try again.",
);
export const INSUFFICIENT_SHARES = en(
  "Your private balance in this position is too low for this amount.",
);
export const UNSUPPORTED_LINK = en(
  "This payment link uses an unsupported format. Ask the sender for a new one.",
);
export const UNSUPPORTED_FILE = en(
  "This payment file uses an unsupported format. Ask the sender for a new one.",
);
export const NOT_A_PAYMENT = en(
  "This isn’t a SEAL payment file. Choose the file the sender gave you.",
);
export const OTHER_POOL = en(
  "This payment belongs to another network or pool.",
);

/**
 * A position's free notes hold less than an action spends, said in its token: what it needs, what
 * is free now, and what actions in flight hold until they settle (`inFlightCopy`). The SDK's
 * `InsufficientSharesError` counts shares; the account turns it into this (`SealAccountWallet`).
 */
export class FundsTooLowError extends Error {
  override name = "FundsTooLowError";
}

/** What the pool's own failures say to a person; undefined for any other error. */
export function sealErrorText(error: unknown): string | undefined {
  if (error instanceof FalseRateError)
    return en(
      "Your RPC reports an Aave balance that can’t be right. Choose another RPC in Settings, then try again.",
    );
  if (error instanceof FundsTooLowError) return error.message;
  // Shares mean nothing to a person: never shown as a count.
  if (error instanceof InsufficientSharesError) return INSUFFICIENT_SHARES;
  if (error instanceof NeedsConsolidationError) return NEEDS_CONSOLIDATION;
  // The SDK never proves with a fee above the one reviewed. A collect or combine stops at the
  // step it refused: the steps before it were sent.
  if (error instanceof RelayFeeRoseError)
    return en(
      "The relay fee rose after you reviewed it, so this step was not sent. Review again to see the new fee.",
    );
  const message = (error as { message?: unknown } | undefined)?.message;
  if (typeof message === "string" && /fewer than two notes/.test(message))
    return en("This position holds fewer than two notes: nothing to combine.");
  return undefined;
}
