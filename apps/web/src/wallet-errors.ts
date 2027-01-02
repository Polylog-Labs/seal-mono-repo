import { en } from "../../shared/i18n/core.ts";

/** The payer declined in the app before the wallet was asked to sign. */
export class PaymentCancelledError extends Error {}

const signatureDeclined = en("Signature request rejected");
const transactionDeclined = en("Transaction request rejected");
const connectionDeclined = en("Connection request rejected");

export function isWalletNotice(text: string) {
  return [signatureDeclined, transactionDeclined, connectionDeclined].includes(
    text,
  );
}

export function walletRejection(
  error: unknown,
  context: "signature" | "connection" = "signature",
): string | undefined {
  let rejected = false;
  let action = "";
  function inspect(value: unknown, depth: number) {
    if (!value || typeof value !== "object" || depth > 4) return;
    const e = value as Record<string, unknown>;
    const message = typeof e.message === "string" ? e.message : "";
    if (
      String(e.code) === "4001" ||
      e.code === "ACTION_REJECTED" ||
      /user (?:rejected|denied) (?:the |a )?(?:request|action|signature|transaction)|ethers-user-denied/i.test(
        message,
      )
    )
      rejected = true;
    if (!action && typeof e.action === "string") action = e.action;
    const payload = e.payload as { method?: unknown } | undefined;
    if (!action && typeof payload?.method === "string") action = payload.method;
    for (const child of [e.info, e.error, e.cause, e.originalError, e.data])
      inspect(child, depth + 1);
  }
  inspect(error, 0);
  if (!rejected) return;
  if (/transaction/i.test(action) && !/signTransaction/i.test(action))
    return transactionDeclined;
  if (/requestAccounts|requestPermissions/i.test(action))
    return connectionDeclined;
  return !action && context === "connection"
    ? connectionDeclined
    : signatureDeclined;
}

/** Provider diagnostics can contain calldata, signatures and private message bodies. */
export function safeErrorMessage(message: unknown, fallback: string) {
  if (
    typeof message !== "string" ||
    !message ||
    /(?:payload|jsonrpc|params|calldata|transaction|argument|value|data|info|version|action)["']?\s*[:=]|0x[0-9a-f]{64,}/i.test(
      message,
    )
  )
    return fallback;
  return message.slice(0, 420);
}

export function walletError(error: unknown): string {
  const value = error as {
    code?: number | string;
    message?: string;
    error?: { code?: number | string };
  } | null;
  const code = value?.code ?? value?.error?.code;
  const declined = walletRejection(error, "connection");
  if (declined) return declined;
  if (code === -32002)
    return en(
      "A request is already waiting in your wallet. Open your wallet to approve or decline it.",
    );
  if (code === 4100)
    return en(
      "Your wallet has not authorized this account. Open your wallet and connect again.",
    );
  return safeErrorMessage(
    value?.message,
    en("Your wallet could not connect. Open it and try again."),
  );
}
