/** Print the saved Transaction Builder file without starting a deployment. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { clearSigningKeys, coreRunDirectory } from "./make-tools.ts";

clearSigningKeys();
const target = process.argv[2];
if (target !== "output-l1-json" && target !== "output-base-json")
  throw new Error("Use make output-l1-json or make output-base-json.");
const network = target === "output-l1-json" ? "ethereum" : "base";
const file = join(coreRunDirectory(network), "safe-launch.json");

try {
  const bytes = readFileSync(file);
  const batch = JSON.parse(bytes.toString("utf8"));
  if (
    batch.chainId !== (network === "ethereum" ? "1" : "8453") ||
    !Array.isArray(batch.transactions) ||
    !batch.transactions.length ||
    !batch.transactions.every(
      (tx: { contractMethod?: { name?: string }; value?: string }) =>
        tx.contractMethod?.name === "registerPosition" && tx.value === "0",
    )
  )
    throw new Error();
  // Preserve the exact file bytes used by the independent deployment check.
  process.stdout.write(bytes);
} catch {
  console.error(
    `Cannot read a valid ${network} launch batch at ${file}. Check the run directory and wait for deployment to complete.`,
  );
  process.exitCode = 1;
}
