import type { PositionPaymentFile as SealPaymentFile } from "@seal-pool/sdk/stark";
import { datedDownloadName, downloadText } from "./files";
import { appShell } from "./platform/shell";

export const PAYMENT_MIME = "application/vnd.sealpool.payment+json";

/** A payment's file, ready to save: the JSON the receiver's app imports (Transfers, Open a transfer). */
export interface PaymentFileDownload {
  name: string;
  text: string;
}

/** Only address payments have an app document type. Bearer links keep their separate expiry flow. */
export function paymentFileDownload(
  file: SealPaymentFile,
  label?: string,
  at = Date.now(),
): PaymentFileDownload {
  return {
    name: datedDownloadName(
      "transfer",
      label,
      at,
      file.kind === "link" ? "json" : "sealpayment",
    ),
    text: JSON.stringify(file),
  };
}

/** Keep this in the original tap. Some browsers only support sharing text or images. */
export function browserPaymentShare(file: PaymentFileDownload) {
  if (
    appShell ||
    typeof navigator === "undefined" ||
    !navigator.share ||
    !navigator.canShare ||
    typeof File === "undefined"
  )
    return;
  try {
    const files = [new File([file.text], file.name, { type: PAYMENT_MIME })];
    if (navigator.canShare({ files })) return { files };
  } catch {
    // A browser without support for custom files can still download one.
  }
}

/** A native download presents the system sheet with a private temporary file. */
export async function sharePaymentFile(file: PaymentFileDownload) {
  const share = browserPaymentShare(file);
  if (share) {
    try {
      await navigator.share(share);
      return;
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") return;
      // Some browsers report support but reject custom file types at handoff.
    }
  }
  await downloadText(file.name, file.text, PAYMENT_MIME);
}
