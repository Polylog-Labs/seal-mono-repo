import { hexlify } from "ethers";
import { parsePaymentAddress } from "./files";

/**
 * What a SEAL address's identicon is drawn from: the owner's public keys, so
 * addresses with the same owner keys match.
 * It holds nothing secret: both keys are in the address itself.
 */
export function avatarSeed(address: string) {
  try {
    const parsed = parsePaymentAddress(address);
    return `${parsed.spendKeyHash}:${hexlify(parsed.viewingPublicKey)}`;
  } catch {
    return address;
  }
}
