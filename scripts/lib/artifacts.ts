import { readFile } from "node:fs/promises";

// Foundry disambiguates same-named source files into subdirectories. Never accidentally
// deploy the vendored Poseidon benchmark reference under the optimized library's name.
export function isOptimizedPoseidon(
  artifact: {
    metadata?: { settings?: { compilationTarget?: Record<string, string> } };
  },
  name: string,
) {
  return (
    artifact.metadata?.settings?.compilationTarget?.[
      `src/libraries/poseidon/${name}.sol`
    ] === name
  );
}

export async function readArtifact(root: string, name: string) {
  const poseidon = /^PoseidonT[34]$/.test(name);
  const candidates = poseidon
    ? [`poseidon/${name}.sol`, `${name}.sol`]
    : [
        ["SepoliaPositionWETH", "SepoliaPositionWstETH"].includes(name)
          ? "SepoliaPositionToken.sol"
          : name === "SepoliaMockV3Pool"
            ? "SepoliaMockUniswapV3.sol"
            : `${name}.sol`,
      ];
  for (const directory of candidates) {
    let artifact;
    try {
      artifact = JSON.parse(
        await readFile(
          `${root}/seal-pool/packages/contracts/out/${directory}/${name}.json`,
          "utf8",
        ),
      );
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT")
        continue;
      throw error;
    }
    // The hash-based stack reuses some names (SealRouteSolver, SealDepositAddressFactory, …);
    // forge may place its build here. Those load through readSealArtifact (seal-artifacts.ts).
    if (artifact.ast?.absolutePath?.startsWith("src/contracts/seal/")) continue;
    if (!poseidon || isOptimizedPoseidon(artifact, name)) return artifact;
  }
  throw new Error(`Missing verified ${name} build artifact; run forge build.`);
}
