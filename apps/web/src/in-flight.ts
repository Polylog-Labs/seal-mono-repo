import { inFlightHoldsUntil, type InFlightRecord } from "@seal-pool/sdk/stark";

/**
 * Whether the Activity page offers to stop waiting for `record`: this device's funding wallet was
 * to send it, no transaction hash came back (a reload or a closed tab during the wallet prompt),
 * and it still holds notes. Releasing them says nothing failed: the record stays open, and if the
 * wallet sent it after all the sync still finds it.
 */
export const releasableInFlight = (
  record: Pick<
    InFlightRecord,
    "via" | "transactionHash" | "state" | "createdAt" | "deadline"
  > & { notes: readonly (bigint | string)[] },
  chainTime: bigint,
) =>
  record.via === "wallet" &&
  !record.transactionHash &&
  (record.state === "proved" || record.state === "submitted") &&
  record.notes.length > 0 &&
  chainTime <= inFlightHoldsUntil(record);
