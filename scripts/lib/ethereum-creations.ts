import assert from "node:assert/strict";
import { keccak256 } from "ethers";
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
