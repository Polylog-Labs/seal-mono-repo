/**
 * Writes the forge ABIs of the hash-based contracts (src/contracts/seal) to
 * `seal-pool/packages/sdk/src/abi/<contract>.json`: the pool, the adapters (intents, RFQ,
 * conversion, sponsored deposits), the deposit-address factory and its addresses, the route solver
 * and the verifiers. These files are the ABI source for the SDK, `seal-cli` and the relayer
 * (`sol!` from JSON). Build the contracts first (`just build-contracts`).
 *
 *   just export-abis            write them
 *   just export-abis --check    fail if any is stale or missing, or another file is there
 */
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SEAL_ABI_CONTRACTS, sealAbiJson } from "../lib/seal-artifacts.ts";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const directory = join(root, "seal-pool/packages/sdk/src/abi");
const check = process.argv.includes("--check");
const expected = new Map<string, string>();
for (const contract of SEAL_ABI_CONTRACTS)
  expected.set(`${contract}.json`, await sealAbiJson(root, contract));

const present = await readdir(directory).catch(() => [] as string[]);
const stale: string[] = [];
for (const file of present)
  if (!expected.has(file)) {
    if (check) stale.push(`${file} (no such contract)`);
    else await rm(join(directory, file));
  }
await mkdir(directory, { recursive: true });
for (const [file, json] of expected) {
  const current = await readFile(join(directory, file), "utf8").catch(
    () => undefined,
  );
  if (current === json) continue;
  if (check) stale.push(current === undefined ? `${file} (missing)` : file);
  else await writeFile(join(directory, file), json);
}
assert.equal(
  stale.length,
  0,
  `Stale ABIs in seal-pool/packages/sdk/src/abi: ${stale.join(", ")}. Run just build-contracts export-abis.`,
);
console.log(
  `${check ? "Checked" : "Wrote"} ${expected.size} ABIs in seal-pool/packages/sdk/src/abi`,
);
