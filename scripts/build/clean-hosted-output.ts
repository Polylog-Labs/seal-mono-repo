import { readdir, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
// A hosted preview must never publish a developer's local chain configuration
// or silently ship development proving keys. Local dev keeps these assets.
const unselectedAssets = new Set([
  "local-config.json",
  "account-state-config.json",
  "testnet-config.json",
  "sepolia-config.json",
  "sepolia-sandbox-config.json",
  "proofs",

  "proof-manifest.json",
  "benchmark-config.json",
  "proof-bundles",
]);

/** Retain only the explicitly reviewed deployment catalog and public previews.
 * Vite copies the entire public directory, including ignored local scenarios. */
export async function cleanHostedOutput(
  output: string,
  selectedCatalog?: string,
) {
  const retained = new Set([
    "preview-config.json",
    "preview-base-config.json",
    selectedCatalog,
  ]);
  for (const name of await readdir(output)) {
    if (retained.has(name)) continue;
    if (
      unselectedAssets.has(name) ||
      /\.(?:wasm|js)$/.test(name) && name !== "unlock-worker.js" ||
      name.endsWith("-config.json") ||
      /^local-scenarios-.*\.json$/.test(name)
    )
      await rm(resolve(output, name), { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await cleanHostedOutput(
    fileURLToPath(new URL("../../apps/web/dist/", import.meta.url)),
  );
