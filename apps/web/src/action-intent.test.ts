import { expect, it } from "vitest";
import { VECTOR_ADDRESS } from "../test-support/payment-recipient";
import { actionIntentHash, readActionIntent } from "../../shared/action-intent";
it("round trips only a bounded draft and does not consume existing payment links", () => {
  const draft = {
    action: "deposit" as const,
    asset: "USDC",
    amount: "12.345678",
  };
  expect(readActionIntent(actionIntentHash(draft))).toEqual(draft);
  expect(readActionIntent("#receive=private-payment")).toBeUndefined();
  expect(
    readActionIntent("#action=action=withdraw&asset=USDC&amount=-1"),
  ).toBeUndefined();
  expect(
    readActionIntent("#action=action=execute&asset=USDC&amount=1"),
  ).toBeUndefined();
  expect(readActionIntent("#action=" + "x".repeat(201))).toBeUndefined();
});

it("preserves recipients and swap destination without interpreting navigation or execution", () => {
  const send = {
    action: "send" as const,
    asset: "USDC",
    amount: "25.123456",
    recipient: VECTOR_ADDRESS,
  };
  expect(readActionIntent(actionIntentHash(send))).toEqual(send);
  // An earlier version's hexadecimal address is not a recipient.
  const legacy = { ...send, recipient: "0x" + "a".repeat(2496) };
  expect(readActionIntent(actionIntentHash(legacy))).toBeUndefined();
  const swap = {
    action: "swap" as const,
    asset: "USDC",
    amount: "500",
    destination: "WBTC",
  };
  expect(readActionIntent(actionIntentHash(swap))).toEqual(swap);
  expect(
    readActionIntent(
      actionIntentHash({ ...send, recipient: "https://example.com" }),
    ),
  ).toBeUndefined();
  expect(
    readActionIntent(actionIntentHash({ ...swap, destination: "USDC" })),
  ).toBeUndefined();
  expect(
    readActionIntent(
      actionIntentHash({ ...send, recipient: send.recipient + "a" }),
    ),
  ).toBeUndefined();
});
