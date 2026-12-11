/**
 * The version of the browser prover a web build serves: the first 16 hex digits of a SHA-256 over
 * the pins of releases/prover/seal-wasm/manifest.json and the source of the app's prover worker
 * (apps/web/workers/stark-prover.ts). The build serves the prover under /prover/<version>/
 * (scripts/build/build-proof-workers.ts) and the page loads it from there (apps/web/vite.config.ts
 * defines `import.meta.env.VITE_STARK_PROVER`). A page left open across a deploy so always loads
 * its own worker and WASM, or nothing: never a newer runtime against its older pins. A deploy
 * that changes neither keeps the same paths.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const manifest = new URL(
  "../../releases/prover/seal-wasm/manifest.json",
  import.meta.url,
);
const worker = new URL(
  "../../apps/web/workers/stark-prover.ts",
  import.meta.url,
);

export function starkProverVersion(): string {
  const { files } = JSON.parse(readFileSync(manifest, "utf8"));
  return createHash("sha256")
    .update(JSON.stringify(files))
    .update("\0")
    .update(readFileSync(worker))
    .digest("hex")
    .slice(0, 16);
}
