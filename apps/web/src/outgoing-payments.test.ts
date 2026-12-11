import { expect, it } from "vitest";
import { xwingPublicKey } from "@seal-pool/sdk";
import { knownRecipient } from "./outgoing-payments";
import { paymentAddress } from "./files";

it("names a payment's recipient by the key of their SEAL address", () => {
  const viewingPublicKey = xwingPublicKey(new Uint8Array(32).fill(7), "viewing");
  const alice = { name: "A", address: paymentAddress({ spendKeyHash: 5n, viewingPublicKey }) };
  const bob = { name: "B", address: paymentAddress({ spendKeyHash: 6n, viewingPublicKey }) };
  const known = [alice, bob];
  expect(knownRecipient(known, { spendKeyHash: 5n })).toBe(alice);
  expect(knownRecipient(known, { spendKeyHash: 6n })).toBe(bob);
  expect(knownRecipient(known, { spendKeyHash: 7n })).toBeUndefined();
  expect(knownRecipient(known, { spendKeyHash: 0n })).toBeUndefined();
  expect(knownRecipient(known, {})).toBeUndefined();
});
