import { parsePaymentAddress } from "./files";
import type { KnownAddress } from "./components/SealAddressChip";

/** The known address whose owner key this is. */
export function knownRecipient(
  known: readonly KnownAddress[],
  match: { spendKeyHash?: bigint },
) {
  if (!match.spendKeyHash) return undefined;
  return known.find((item) => {
    try {
      return (
        parsePaymentAddress(item.address).spendKeyHash === match.spendKeyHash
      );
    } catch {
      return false;
    }
  });
}
