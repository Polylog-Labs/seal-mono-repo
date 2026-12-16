import { parsePaymentAddress, paymentAddress } from "./files";
import { parseAmount } from "./math";
import { shareBase } from "./network";
import type { Config, TokenSymbol } from "./types";

export interface PaymentRequest {
  version: 1;
  chainId: number;
  deploymentId: string;
  token: TokenSymbol;
  amount: string;
  recipient: string;
}

export function validatePaymentRequest(
  value: unknown,
  config: Config,
): PaymentRequest {
  const r = value as PaymentRequest | null;
  if (
    !r ||
    r.version !== 1 ||
    r.chainId !== config.chainId ||
    r.deploymentId !== config.deploymentId
  )
    throw new Error(
      "This payment request belongs to a different network or SEAL deployment.",
    );
  if (
    !config.tokens.some((t) => t.symbol === r.token) ||
    typeof r.amount !== "string" ||
    typeof r.recipient !== "string"
  )
    throw new Error("Invalid payment request.");
  parseAmount(
    r.amount,
    config.tokens.find((t) => t.symbol === r.token)!.decimals,
  );
  const recipient = paymentAddress(parsePaymentAddress(r.recipient));
  return {
    version: 1,
    chainId: r.chainId,
    deploymentId: r.deploymentId,
    token: r.token,
    amount: r.amount,
    recipient,
  };
}

export function paymentRequestLink(
  request: PaymentRequest,
  config: Config,
  base = window.location.href,
) {
  const valid = validatePaymentRequest(request, config);
  const url = shareBase(base);
  url.search = "";
  // Fragments stay in the browser; they are not sent in HTTP requests or referrers.
  url.hash = `request=${encodeURIComponent(JSON.stringify(valid))}`;
  return url.href;
}

export function readPaymentRequest(hash: string, config: Config) {
  if (!hash.startsWith("#request=")) return null;
  if (hash.length > 5000) throw new Error("Payment request is too large.");
  let value: unknown;
  try {
    value = JSON.parse(decodeURIComponent(hash.slice(9)));
  } catch {
    throw new Error("This payment request link is incomplete or invalid.");
  }
  return validatePaymentRequest(value, config);
}
