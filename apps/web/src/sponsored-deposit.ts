import type { Config } from "./types";

/** The adapter when both it and an intent service are configured. */
export function sponsoredDepositAdapter(config: Config) {
  const adapter = config.walletDeployment?.depositAdapter;
  return adapter &&
    config.relayerUrl &&
    config.relayerSubmissionKey &&
    config.relayerTransport === "private-queue"
    ? adapter
    : undefined;
}

export function sponsoredDepositAmounts(amount: bigint, fee: bigint) {
  if (fee <= 0n || amount <= fee)
    throw new Error("The amount must be larger than the intent service fee.");
  return { credited: amount - fee };
}

/** Shares the deposit must mint: the pool's preview less 0.5% for a moving share price. */
export function depositMinimumShares(preview: bigint) {
  const minimum = (preview * 995n) / 1000n;
  if (minimum <= 0n) throw new Error("Enter a larger deposit amount.");
  return minimum;
}
