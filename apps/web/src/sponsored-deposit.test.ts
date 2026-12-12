import { expect, it } from "vitest";
import { sponsoredDepositAdapter } from "./sponsored-deposit";
import type { Config } from "./types";
const adapter = "0x" + "22".repeat(20);
const config = {
  walletDeployment: { depositAdapter: adapter },
  relayerTransport: "private-queue",
  relayerUrl: "https://relay.example",
  relayerSubmissionKey: "pinned",
} as Config;

it("are offered only with both the adapter and a private intent service", () => {
  expect(sponsoredDepositAdapter(config)).toBe(adapter);
  expect(
    sponsoredDepositAdapter({ ...config, relayerUrl: undefined }),
  ).toBeUndefined();
  expect(
    sponsoredDepositAdapter({
      ...config,
      walletDeployment: {
        ...config.walletDeployment!,
        depositAdapter: undefined,
      },
    }),
  ).toBeUndefined();
});

it("accept a deposit fee cap between the expected fee and twice it", async () => {
  const { depositFeeCapAccepted } = await import("./seal-sponsored-deposit");
  expect(depositFeeCapAccepted(100n, 100n)).toBe(true);
  // The relayer's signing price is at most twice the next block's.
  expect(depositFeeCapAccepted(100n, 200n)).toBe(true);
  expect(depositFeeCapAccepted(100n, 201n)).toBe(false);
  expect(depositFeeCapAccepted(100n, 99n)).toBe(false);
  expect(depositFeeCapAccepted(0n, 0n)).toBe(false);
});
