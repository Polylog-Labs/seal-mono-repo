import { describe, it, expect } from "vitest";
import { xwingPublicKey } from "@seal-pool/sdk";
import { paymentAddress } from "./files";
import { paymentRequestLink, readPaymentRequest } from "./payment-request";
import type { Config } from "./types";
const config = {
  chainId: 31337,
  deploymentId: "test",
  tokens: [{ symbol: "USDC" }, { symbol: "USDT" }],
} as Config;
const recipient = paymentAddress({
  spendKeyHash: 123n,
  viewingPublicKey: xwingPublicKey(new Uint8Array(32).fill(5), "viewing"),
});
const request = {
  version: 1 as const,
  chainId: 31337,
  deploymentId: "test",
  token: "USDC" as const,
  amount: "123.456789",
  recipient,
};
describe("payment requests", () => {
  it("opens a native request on the web without exposing its contents in a query", () => {
    const url = new URL(
      paymentRequestLink(request, config, "tauri://localhost/?old=1#stale"),
    );
    expect(url.origin + url.pathname + url.search).toBe(
      "https://app.sealpool.app/",
    );
    expect(readPaymentRequest(url.hash, config)).toEqual(request);
  });
  it("round trips with no request data in path or query", () => {
    const url = new URL(
      paymentRequestLink(request, config, "https://seal.example/?old=1"),
    );
    expect(url.search).toBe("");
    expect(readPaymentRequest(url.hash, config)).toEqual(request);
  });
  it.each(["0", "-1", "1e6", "1.0000001", "<script>"])(
    "rejects invalid amount %s",
    (amount) =>
      expect(() =>
        paymentRequestLink(
          { ...request, amount },
          config,
          "https://seal.example",
        ),
      ).toThrow(),
  );
  it("rejects another chain, deployment, asset, recipient and oversized content", () => {
    for (const change of [
      { chainId: 1 },
      { deploymentId: "old" },
      { token: "ETH" },
      { recipient: "0x123" },
    ])
      expect(() =>
        paymentRequestLink(
          { ...request, ...change } as any,
          config,
          "https://seal.example",
        ),
      ).toThrow();
    expect(() =>
      readPaymentRequest("#request=" + "a".repeat(5001), config),
    ).toThrow();
    expect(() => readPaymentRequest("#request=%ZZ", config)).toThrow();
  });
});
