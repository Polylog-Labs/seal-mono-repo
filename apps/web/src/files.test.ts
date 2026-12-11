import { expect, it } from "vitest";
import { createRootPhrase, deriveRootKeys } from "./account-root";
import { paymentAddress, parsePaymentAddress } from "./files";

it("reads its own addresses", async () => {
  const keys = await deriveRootKeys(createRootPhrase());
  expect(parsePaymentAddress(paymentAddress(keys)).viewingPublicKey).toEqual(keys.viewingPublicKey);
  expect(parsePaymentAddress(paymentAddress(keys)).spendKeyHash).toBe(
    keys.spendKeyHash,
  );
  expect(() => parsePaymentAddress("0x1234")).toThrow("starts with SEAL_");
});
