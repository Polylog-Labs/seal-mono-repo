import { keccak256, toBeHex, toUtf8Bytes, getBytes } from "ethers";
import { encodeSealAddress, xwingPublicKey } from "@seal-pool/sdk/stark";
import { en } from "../../../shared/i18n/core";
import { parsePaymentAddress } from "../files";
import { contactAddressProblem } from "../contacts";
import {
  addressName,
  sealAddressLabel,
  type KnownAddress,
} from "../components/SealAddressChip";
import { sandboxSpendKey, type SandboxAddressName } from "../sandbox-addresses";

const remembered = new Map<SandboxAddressName, string>();

/**
 * The sandbox's example SEAL address of `name`, in the live format: the example owner key
 * (`sandboxSpendKey`) and a viewing key from a public seed. Anyone can derive these keys, so they
 * protect nothing: they only let the sandbox show and check addresses as the live app does.
 */
export function sandboxAddress(name: SandboxAddressName) {
  let address = remembered.get(name);
  if (!address) {
    const seed = getBytes(
      keccak256(toUtf8Bytes(`SEAL sandbox example viewing key:${name}`)),
    );
    address = encodeSealAddress({
      pk: toBeHex(sandboxSpendKey(name), 32),
      viewingKey: xwingPublicKey(seed, "viewing"),
    });
    remembered.set(name, address);
  }
  return address;
}

/** The example contacts every sandbox starts with. */
export function sandboxContacts() {
  return [
    { name: en("Alex (demo)"), address: sandboxAddress("Alex") },
    { name: en("Sam (demo)"), address: sandboxAddress("Sam") },
  ];
}

/** Whether `address` is the sandbox account's own example address. */
export function isOwnSandboxAddress(address: string) {
  try {
    return (
      parsePaymentAddress(address.trim()).spendKeyHash ===
      sandboxSpendKey("You")
    );
  } catch {
    return false;
  }
}

/** Why the sandbox can't pay `address`, or nothing when it can. */
export function demoRecipientProblem(address: string) {
  return (
    contactAddressProblem(address, 1) ??
    (isOwnSandboxAddress(address)
      ? en("You cannot send assets to yourself. Choose another recipient.")
      : undefined)
  );
}

/** The sandbox account's names for addresses: its contacts and its own address. */
export function demoKnownAddresses(contacts: readonly KnownAddress[]) {
  return [
    ...contacts,
    { name: en("Your sandbox address"), address: sandboxAddress("You") },
  ];
}

/** How the sandbox names an address: a contact's name, else its short form. */
export function demoAddressName(
  address: string,
  contacts: readonly KnownAddress[],
) {
  return (
    addressName(address, demoKnownAddresses(contacts)) ??
    sealAddressLabel(address)
  );
}
