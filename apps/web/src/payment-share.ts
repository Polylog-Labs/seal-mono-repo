import type { PositionPaymentFile as SealPaymentFile } from "@seal-pool/sdk/stark";
import { datedDownloadName } from "./files";

/** A payment's file, ready to save: the JSON the receiver's app imports (Transfers, Open a transfer). */
export interface PaymentFileDownload {
  name: string;
  text: string;
}

/** The file to send when no link can carry the payment: the same JSON the payment files use. */
export function paymentFileDownload(
  file: SealPaymentFile,
  label?: string,
  at = Date.now(),
): PaymentFileDownload {
  return {
    name: datedDownloadName("transfer", label, at, "json"),
    text: JSON.stringify(file),
  };
}
