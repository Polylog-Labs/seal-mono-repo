import { keccak256, toUtf8Bytes } from "ethers";
import { en } from "../../shared/i18n/core";
import { parsePaymentAddress } from "./files";

/**
 * The sandbox's example SEAL addresses: yours and two friends'. They are real SEAL addresses in
 * form, so the sandbox's send card, address book and receive tab read them as the live app does,
 * but their owner key (`pk`) is a hash nobody holds the preimage of. The live app refuses to pay
 * them (`sandboxAddressProblem`): a payment to one could never be spent.
 */
export const SANDBOX_ADDRESS_NAMES = ["You", "Alex", "Sam"] as const;
export type SandboxAddressName = (typeof SANDBOX_ADDRESS_NAMES)[number];

/** KoalaBear's modulus: each of `pk`'s eight words is below it. */
const P = 0x7f000001n;

/** The example owner key of `name`: eight KoalaBear elements from a labelled hash. */
export function sandboxSpendKey(name: SandboxAddressName) {
  const digest = BigInt(
    keccak256(toUtf8Bytes(`SEAL sandbox example address:${name}`)),
  );
  let pk = 0n;
  for (let word = 7; word >= 0; word--)
    pk = (pk << 32n) | ((digest >> BigInt(word * 32)) & 0xffffffffn) % P;
  return pk;
}

const SANDBOX_KEYS = new Set(SANDBOX_ADDRESS_NAMES.map(sandboxSpendKey));

/** Whether `address` is one of the sandbox's example addresses. */
export function isSandboxAddress(address: string) {
  try {
    return SANDBOX_KEYS.has(parsePaymentAddress(address.trim()).spendKeyHash);
  } catch {
    return false;
  }
}

export const SANDBOX_ADDRESS_PROBLEM = en(
  "This is an example address from the SEAL sandbox. Nobody can spend a payment to it. Ask the person for their own SEAL address.",
);

/** For the live app: an example address is never paid. */
export function sandboxAddressProblem(address: string) {
  return isSandboxAddress(address) ? SANDBOX_ADDRESS_PROBLEM : undefined;
}
