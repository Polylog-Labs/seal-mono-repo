import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
  STALE_GAS_MESSAGE,
  changedGasSources,
  measuredGasDigest,
  measuredGasSourceFiles,
} from "../../../../scripts/lib/measured-gas-sources.ts";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const readJson = (path: string) =>
  JSON.parse(readFileSync(root + path, "utf8"));
const measured = readJson("config/measured-gas.json");

// config/measured-gas.json must describe the contracts in this tree. Any change to the SealPool, its
// verifiers or adapters, or the pinned prover needs a new measurement.
it("measured gas matches the current contract sources", async () => {
  const current = await measuredGasSourceFiles(root);
  const changed = changedGasSources(measured.sources.files, current);
  if (measuredGasDigest(current) !== measured.sources.digest || changed.length)
    throw new Error(
      `${STALE_GAS_MESSAGE} (changed: ${changed.join(", ") || "digest"})`,
    );
  expect(measuredGasDigest(measured.sources.files)).toBe(
    measured.sources.digest,
  );
});

it("pins the Ethereum fork measurements to the profile's fork and every relayed operation", () => {
  const profile = readJson(
    "seal-pool/packages/contracts/deployments/profiles/ethereum.json",
  );
  expect(measured.chain.fork.chainId).toBe(profile.chainId);
  expect(measured.chain.fork.block).toBeGreaterThan(0);
  expect(measured.chain.fork.hash).toMatch(/^0x[0-9a-f]{64}$/);
  if (measured.chain.fork.block === profile.forkBlock)
    expect(measured.chain.fork.hash).toBe(profile.forkBlockHash);
  expect(measured.chain.aavePool).toBe(profile.aavePool);
  for (const id of [
    "transfer-2-relayed",
    "withdraw-2-relayed",
    "consolidate-relayed",
    "consolidate-8",
  ])
    expect(measured.measurements).toContainEqual(
      expect.objectContaining({ id }),
    );
});

it("reports which sources changed", () => {
  expect(
    changedGasSources({ a: "1", b: "2" }, { a: "1", b: "3", c: "4" }),
  ).toEqual(["b", "c"]);
});
