import { expect, it } from "vitest";
import { xwingPublicKey } from "@seal-pool/sdk";
import { paymentAddress } from "./files";
import {
  tokenAmountValidation,
  transferRecipientError,
} from "./transfer-validation";

it.each([0, 6, 8, 18])(
  "accepts one base unit and rejects fractional units at %i decimals",
  (decimals) => {
    const unit = decimals ? `0.${"0".repeat(decimals - 1)}1` : "1";
    expect(tokenAmountValidation(unit, decimals, "TEST").value).toBe(1n);
    const fraction = `0.${"0".repeat(decimals)}1`;
    expect(
      tokenAmountValidation(fraction, decimals, "TEST").value,
    ).toBeUndefined();
    expect(tokenAmountValidation(fraction, decimals, "TEST").error).toContain(
      `TEST supports up to ${decimals} decimal places.`,
    );
  },
);
it.each(["0", "-1", "1e-6", "NaN"])("rejects %s without rounding", (value) => {
  expect(tokenAmountValidation(value, 6, "USDC").value).toBeUndefined();
});
it("compares the private recipient identity even with a different viewing key", () => {
  const address = paymentAddress({
    spendKeyHash: 42n,
    viewingPublicKey: xwingPublicKey(new Uint8Array(32), "viewing"),
  });
  expect(transferRecipientError(` ${address} `, 42n)).toContain("yourself");
  // The same address is valid on every network.
  expect(transferRecipientError(address, 43n)).toBe("");
});
