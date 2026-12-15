import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join, relative, resolve } from "node:path";

/**
 * The Solidity sources whose gas `config/measured-gas.json` records, relative to the repository
 * root: the hash-based pool, its verifiers, hasher and adapters. A directory entry ending in `/**`
 * includes its subdirectories. The pinned prover's manifest is included: its proofs are the
 * calldata measured.
 */
export const MEASURED_GAS_SOURCES = [
  "seal-pool/packages/contracts/src/contracts/seal/**",
] as const;
export const MEASURED_GAS_MANIFESTS = [
  "releases/prover/seal-wasm/manifest.json",
];
export const STALE_GAS_MESSAGE =
  "contracts changed since gas was measured: run just measure-gas";

const sha256 = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");

async function list(directory: string, deep: boolean): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (deep) files.push(...(await list(path, true)));
    } else if (entry.isFile() && entry.name.endsWith(".sol")) files.push(path);
  }
  return files;
}

/** SHA-256 of each measured source, keyed by its repository path, in path order. */
export async function measuredGasSourceFiles(root: string) {
  const paths = new Set<string>();
  for (const pattern of MEASURED_GAS_SOURCES) {
    if (pattern.endsWith("/**") || pattern.endsWith("/*")) {
      const deep = pattern.endsWith("/**");
      const directory = resolve(root, pattern.replace(/\/\*\*?$/, ""));
      for (const file of await list(directory, deep))
        paths.add(relative(root, file).split("\\").join("/"));
    } else paths.add(pattern);
  }
  for (const manifest of MEASURED_GAS_MANIFESTS) paths.add(manifest);
  const files: Record<string, string> = {};
  for (const path of [...paths].sort())
    files[path] = sha256(await readFile(resolve(root, path)));
  return files;
}

/** One digest over the measured sources: each file's hash and path, in path order. */
export function measuredGasDigest(files: Record<string, string>) {
  return sha256(
    Object.keys(files)
      .sort()
      .map((path) => `${files[path]}  ${path}\n`)
      .join(""),
  );
}

/** Paths whose content differs between a recorded and a current file list. */
export function changedGasSources(
  recorded: Record<string, string>,
  current: Record<string, string>,
) {
  return [...new Set([...Object.keys(recorded), ...Object.keys(current)])]
    .filter((path) => recorded[path] !== current[path])
    .sort();
}

/** Check both the receipt's file list and digest against the checkout being built. */
export async function assertCurrentGasSources(
  root: string,
  recorded: { files: Record<string, string>; digest: string },
) {
  const current = await measuredGasSourceFiles(root);
  const changed = changedGasSources(recorded.files, current);
  if (changed.length || measuredGasDigest(current) !== recorded.digest)
    throw new Error(
      `${STALE_GAS_MESSAGE} (changed: ${changed.join(", ") || "digest"})`,
    );
}
