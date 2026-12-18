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
  deployedBytecode: {
    object: string;
    immutableReferences?: Record<string, { start: number; length: number }[]>;
  };
  metadata?: { settings?: { optimizer?: { runs?: number }; viaIR?: boolean } };
  ast: {
    absolutePath: string;
    nodes?: {
      name?: string;
      nodes?: { id: number; name: string; mutability?: string }[];
    }[];
  };
};

const listings = new Map<string, Promise<string[]>>();

/**
 * Forge's build of `contract` from `src/contracts/seal/<file>`.
 *
 * Forge writes one artifact per compiler profile for a file built under several
 * (`foundry.toml`: Name.json, Name.<profile>.json), and uses subdirectories of `out/` to
 * disambiguate contracts with the same name. Select by source, preferring via-IR and
 * then the highest optimizer runs available. A partial build can omit the release profile.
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

/** Several generated creation contracts share a Solidity source file. */
export function readSealCreation(root: string, name: string) {
  let file = name + ".sol";
  if (/^RootTransact16P100Data[012]$/.test(name))
    file = "verifiers/generated/RootTransact16P100Data.sol";
  if (name === "TransactP100TData" || name === "ConsolidateP100TData")
    file = "verifiers/generated/" + file;
  return readSealArtifact(root, name, file);
}

/** The ABI of `contract`, as `just export-abis` writes it: one JSON array, two-space indent. */
export async function sealAbiJson(root: string, contract: string) {
  const { abi } = await readSealArtifact(root, contract);
  return JSON.stringify(abi, null, 2) + "\n";
}
