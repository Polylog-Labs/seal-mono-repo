import { en } from "../../shared/i18n/core";
import { parsePaymentAddress } from "./files";
import { parseAmount } from "./math";

export function transferRecipientError(address: string, ownIdentity?: bigint) {
  if (!address.trim()) return en("Enter the recipient’s SEAL address.");
  try {
    const recipient = parsePaymentAddress(address.trim());
    return recipient.spendKeyHash === ownIdentity
      ? en("You cannot send assets to yourself. Choose another recipient.")
      : "";
  } catch (error) {
    return (error as Error).message;
  }
}

export function tokenAmountValidation(
  input: string,
  decimals: number,
  symbol: string,
) {
  try {
    return { value: parseAmount(input, decimals), error: "" };
  } catch (error) {
    return {
      value: undefined,
      error: (error as Error).message.includes("decimal")
        ? en`${symbol} supports up to ${decimals} decimal places.`
        : (error as Error).message,
    };
  }
}
