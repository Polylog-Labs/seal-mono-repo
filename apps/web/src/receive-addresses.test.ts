import { expect, it, describe } from "vitest";
import { xwingPublicKey } from "@seal-pool/sdk";
import { canonicalContactAddress, contactId } from "./contacts";
import { paymentAddress } from "./files";
describe("a SEAL address in contacts", () => {
  const keys = {
    spendKeyHash: 5n,
    viewingPublicKey: xwingPublicKey(new Uint8Array(32).fill(7), "viewing"),
  };
  it("is one contact however it was pasted, and another key is another contact", () => {
    const address = paymentAddress(keys);
    const wrapped = `${address.slice(0, 700)}\n  ${address.slice(700)}`;
    const other = paymentAddress({ ...keys, spendKeyHash: 6n });
    expect(canonicalContactAddress(wrapped, 1)).toBe(address);
    expect(contactId(wrapped, 1)).toBe(contactId(address, 1));
    expect(contactId(other, 1)).not.toBe(contactId(address, 1));
  });
});
