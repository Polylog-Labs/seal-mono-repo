import { test } from "vitest";

// Both scripts start and stop their own local Anvil fork. Leave enough time for
// the single-threaded browser prover to produce real proofs for each operation.
const hour = 60 * 60 * 1000;
test(
  "wallet operations on the Ethereum fork",
  async () => {
    await import("./stark-sdk-fork.ts");
  },
  hour,
);

test(
  "account statements on the Ethereum fork",
  async () => {
    await import("./statement-fork.ts");
  },
  hour,
);
