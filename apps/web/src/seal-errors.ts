/**
 * What the hash-based pool's own failures say to a person, and what each offers to do next.
 * Errors stay English (`en`) and are shown with `say`; a time is filled in where it is shown.
 */
import {
  InsufficientSharesError,
  NeedsConsolidationError,
  RefundNotReadyError,
} from "@seal-pool/sdk/stark";
import { en } from "../../shared/i18n/core";
import { errorText } from "./errors";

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

export type SealFailure =
  | { kind: "refund-not-ready"; availableAt: number }
  | { kind: "needs-consolidation"; position: string }
  | { kind: "insufficient" }
  | { kind: "text"; text: string };

/** The failure behind `error`, with what the app offers for it. */
export function sealFailure(error: unknown): SealFailure {
  if (error instanceof RefundNotReadyError)
    return { kind: "refund-not-ready", availableAt: Number(error.availableAt) };
  if (error instanceof NeedsConsolidationError)
    return { kind: "needs-consolidation", position: error.position };
  if (error instanceof InsufficientSharesError) return { kind: "insufficient" };
  const message = (error as { message?: unknown } | undefined)?.message;
  if (typeof message === "string" && /fewer than two notes/.test(message))
    return {
      kind: "text",
      text: en("This position holds fewer than two notes: nothing to combine."),
    };
  return { kind: "text", text: errorText(error) };
}
