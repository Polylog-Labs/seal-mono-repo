import { paymentFileText, readPaymentLinkText } from "./seal-payments";
import type { Config } from "./types";

export function readTransferLink(input: string, config: Pick<Config, "chainId" | "pool">) {
  const linked = readPaymentLinkText(input);
  if (!linked) return null;
  const { file } = linked;
  if (file.chainId !== config.chainId || file.pool.toLowerCase() !== config.pool.toLowerCase())
    throw new Error("This transfer belongs to a different pool.");
  if (linked.expiresAt !== undefined && linked.expiresAt <= Date.now())
    throw new Error("This payment link has expired.");
  return paymentFileText(file);
}
