import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { dataLength, keccak256 } from "ethers";
import ethereum from "../../seal-pool/packages/contracts/deployments/profiles/ethereum.json" with { type: "json" };
import { readSealCreation, type SealArtifact } from "./seal-artifacts.ts";
import { sha256Hex } from "./deploy-plan.ts";

/** The deployment journal and the rehearsal build must identify the same profile. */
export const ethereumPlanSha256 = (commit: string) =>
  sha256Hex(commit + JSON.stringify(ethereum));

/** Load each rehearsed creation once, before displaying or using a deployment plan. */
export async function readEthereumCreations(root: string) {
  const artifacts = new Map<string, SealArtifact>();
  for (const [name, hash] of Object.entries(
    ethereum.deployment.creationCodeHashes,
  )) {
    const artifact = await readSealCreation(root, name);
    assert.equal(
      keccak256(artifact.bytecode.object),
      hash,
      `Ethereum creation bytecode mismatch for ${name}. Run just build-contracts from a clean checkout.`,
    );
    artifacts.set(name, artifact);
  }
  return artifacts;
}

/** The five table constructors return a STOP byte and their data literal.
 * Solc's deployedBytecode contains only the unused fallback for these contracts.
 * Check each returned literal against the length and code hash in its verifier. */
export async function readVerifierData(root: string) {
  const dir = join(
    root,
    "seal-pool/packages/contracts/src/contracts/seal/verifiers/generated",
  );
  const runtimes = new Map<string, string>();
  for (const verifier of [
    "TransactP100T",
    "ConsolidateP100T",
    "RootTransact16P100",
  ]) {
    const source = await readFile(join(dir, verifier + "Data.sol"), "utf8");
    const constants = await readFile(
      join(dir, verifier + "Constants.sol"),
      "utf8",
    );
    const tables = source.matchAll(
      /contract (\w+Data(\d*)) \{\s+constructor\(\) \{\s+bytes memory d = hex"(00[0-9a-f]+)";\s+assembly \{\s+return\(add\(d, 32\), mload\(d\)\)/g,
    );
    for (const [, name, part, bytes] of tables) {
      const code = "0x" + bytes;
      assert.equal(name, verifier + "Data" + part);
      assert.ok(!runtimes.has(name), name);
      const prefix = "constant DATA" + part;
      assert.ok(
        constants.includes(prefix + "_LEN = " + (dataLength(code) - 1) + ";"),
        name,
      );
      assert.ok(
        constants.includes(prefix + "_CODEHASH = " + keccak256(code) + ";"),
        name,
      );
      runtimes.set(name, code);
    }
  }
  const expected = Object.keys(ethereum.deployment.creationCodeHashes).filter(
    (name) => /Data\d*$/.test(name),
  );
  assert.deepEqual([...runtimes.keys()].sort(), expected.sort());
  return runtimes;
}
