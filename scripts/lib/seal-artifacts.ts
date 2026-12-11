import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

/** The hash-based contracts in the contracts package (`crates/IMPORT` maps them upstream). */
export const SEAL_SOURCES = "src/contracts/seal";

/**
 * The contracts whose ABIs the SDK, `seal-cli` and the relayer read from
 * `seal-pool/packages/sdk/src/abi/<name>.json` (`just export-abis`).
 */
export const SEAL_ABI_CONTRACTS = [
  "SealPool",
  "IntentAdapter",
  "RfqAdapter",
  "ConvertAdapter",
  "DepositAdapter",
  "SealDepositAddressFactory",
  "SealDepositAddress",
  "SealRouteSolver",
  "TransactVerifierP100T",
  "ConsolidateVerifierP100T",
  "RootVerifierTransact16P100",
  "BatchSettlement",
  "CallAdapter",
] as const;

export type SealArtifact = {
  abi: any[];
  bytecode: { object: string; linkReferences?: object };
  deployedBytecode: { object: string };
  metadata?: { settings?: { optimizer?: { runs?: number }; viaIR?: boolean } };
  ast: { absolutePath: string };
};

const listings = new Map<string, Promise<string[]>>();

/**
 * Forge's build of `contract` from `src/contracts/seal/<file>`.
 *
 * Forge writes one artifact per compiler profile for a file built under several
 * (`foundry.toml`: Name.json, Name.<profile>.json), and uses subdirectories of `out/` to
 * disambiguate contracts with the same name. Look up each build by its source path. Of several, the deployment build is the via-IR one with the most optimizer
 * runs: the pool and the adapters at 833, the verifiers at 500 (their constraint stages fit
 * EIP-170 only there), the 16-slot root verifier at 2,700 and the hasher on the legacy pipeline (its only
 * build). A data contract deploys the same code under any profile.
 */
export async function readSealArtifact(
  root: string,
  contract: string,
  file = `${contract}.sol`,
): Promise<SealArtifact> {
  const out = join(root, "seal-pool/packages/contracts/out");
  let listing = listings.get(out);
  if (!listing) {
    listing = readdir(out, { recursive: true }).then((entries) =>
      entries.filter((entry) => entry.endsWith(".json")).sort(),
    );
    listings.set(out, listing);
  }
  const sourceFile = file.split("/").pop()!;
  const directory = `${sourceFile}/`;
  const sources = new Set<string>();
  const builds: SealArtifact[] = [];
  for (const entry of await listing.catch(() => [])) {
    const name = entry.slice(entry.lastIndexOf("/") + 1);
    if (
      !entry.slice(0, -name.length).endsWith(directory) ||
      name.split(".")[0] !== contract
    )
      continue;
    const artifact = JSON.parse(await readFile(join(out, entry), "utf8"));
    const source = artifact.ast?.absolutePath;
    if (!source?.startsWith(`${SEAL_SOURCES}/`)) continue;
    if (
      file.includes("/")
        ? source !== `${SEAL_SOURCES}/${file}`
        : !source.endsWith(`/${file}`)
    )
      continue;
    sources.add(source);
    builds.push(artifact);
  }
  if (!builds.length)
    throw new Error(
      `Missing ${SEAL_SOURCES}/${file}:${contract} build artifact; run just build-contracts.`,
    );
  if (sources.size !== 1)
    throw new Error(
      `Multiple sources for ${contract}: ${[...sources].join(", ")}`,
    );
  const rank = (artifact: SealArtifact) => {
    const settings = artifact.metadata?.settings;
    return (settings?.viaIR ? 1e9 : 0) + (settings?.optimizer?.runs ?? 0);
  };
  return builds.sort((a, b) => rank(b) - rank(a))[0];
}

/** The ABI of `contract`, as `just export-abis` writes it: one JSON array, two-space indent. */
export async function sealAbiJson(root: string, contract: string) {
  const { abi } = await readSealArtifact(root, contract);
  return JSON.stringify(abi, null, 2) + "\n";
}
