/** Unsigned rehearsal evidence. No release envelope, signing digest or publishing path. */
import assert from "node:assert/strict";
import type { verifyMainnetDeployment } from "../build/mainnet-deployment.ts";
import { ethereumPlanSha256 } from "../lib/ethereum-creations.ts";
import {
  hashBinary,
  hashSite,
  parseBinary,
  pinnedToolchain,
  releaseProver,
} from "./manifest.ts";

export function forkSource(git: (...args: string[]) => string) {
  assert.equal(
    git("status", "--porcelain"),
    "",
    "Build fork evidence from a clean checkout",
  );
  return {
    commit: git("rev-parse", "HEAD"),
    sourceTree: git("rev-parse", "HEAD^{tree}"),
  };
}

export async function ethereumForkManifest(
  site: string,
  source: ReturnType<typeof forkSource>,
  deployment: Awaited<ReturnType<typeof verifyMainnetDeployment>>,
  inputs: string[],
) {
  assert.ok(deployment.fork, "Expected a local Ethereum fork");
  assert.match(deployment.fork.hash, /^0x[0-9a-f]{64}$/i);
  assert.equal(
    deployment.target,
    "fork-" + deployment.fork.hash,
    "Wrong fork target",
  );
  assert.equal(deployment.commit, source.commit, "Wrong deployment commit");
  assert.equal(
    deployment.planSha256,
    ethereumPlanSha256(source.commit),
    "Wrong Ethereum deployment profile",
  );
  const hashed = await hashSite(site);
  assert.ok(hashed.files["index.html"], "Missing wallet entry point");
  assert.equal(
    hashed.files["mainnet-config.json"],
    deployment.records["mainnet-config.json"],
    "Built wallet differs from verified fork configuration",
  );
  const names = new Set<string>();
  const binaries = await Promise.all(
    inputs.map(async (input) => {
      const binary = parseBinary(input);
      assert.ok(binary.target, "Specify --binary NAME:TARGET=PATH");
      const id = binary.name + ":" + binary.target;
      assert.ok(!names.has(id), "Duplicate binary name and target");
      names.add(id);
      const result = await hashBinary(binary);
      assert.ok(result.bytes > 0, "Empty binary " + id);
      return result;
    }),
  );
  return {
    format: "seal-ethereum-fork-evidence",
    version: 1,
    ...source,
    toolchain: await pinnedToolchain(),
    deployment,
    site: {
      files: hashed.files,
      count: Object.keys(hashed.files).length,
      bytes: hashed.bytes,
      sha256sums: hashed.sums.digest,
    },
    prover: await releaseProver(hashed.files, true),
    binaries,
    missingBinaries: ["seal", "seal-intent-service", "seal-stark"].filter(
      (name) => !binaries.some((binary) => binary.name === name),
    ),
  };
}
