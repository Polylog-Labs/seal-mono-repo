import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

export const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
export const sha256 = (bytes) =>
  createHash("sha256").update(bytes).digest("hex");

export async function readProductionToolchain(rootDir = repositoryRoot) {
  const bytes = await readFile(
    resolve(rootDir, "config/production-toolchain.json"),
  );
  const policy = JSON.parse(bytes);
  return { policy, sha256: sha256(bytes) };
}

/** Verify effective settings, including environment overrides, rather than only TOML text. */
export async function checkProductionToolchain(rootDir = repositoryRoot) {
  const { policy, sha256: policySha256 } =
    await readProductionToolchain(rootDir);
  const forge = process.env.FORGE || "forge";
  const foundry = execFileSync(forge, ["--version"], { encoding: "utf8" });
  assert.match(
    foundry,
    new RegExp(
      `^forge Version: ${policy.foundry.replaceAll(".", "\\.")}(?:-|\\s)`,
    ),
    `Select Foundry ${policy.foundry} explicitly; current executable is ${forge}`,
  );
  const settings = JSON.parse(
    execFileSync(
      forge,
      [
        "config",
        "--root",
        resolve(rootDir, "seal-pool/packages/contracts"),
        "--json",
      ],
      { encoding: "utf8" },
    ),
  );
  const expected = policy.compilerSettings;
  assert.deepEqual(
    {
      solc: settings.solc,
      optimizer: { enabled: settings.optimizer, runs: settings.optimizer_runs },
      evmVersion: settings.evm_version,
      viaIR: settings.via_ir,
      metadata: {
        bytecodeHash: settings.bytecode_hash,
        appendCBOR: settings.cbor_metadata,
      },
    },
    { solc: policy.solc.split("+")[0], ...expected },
    "Production compiler settings changed",
  );
  return {
    policySha256,
    foundry: foundry.trim(),
    node: process.version,
    settings: expected,
  };
}

/** Check compiler-emitted metadata before accepting any generated runtime. */
export function checkVerifierCompiler(metadata, policy) {
  const settings = metadata?.settings;
  assert.equal(
    metadata?.compiler?.version,
    policy.solc,
    "Unexpected Solidity compiler",
  );
  assert.deepEqual(
    settings?.optimizer,
    policy.compilerSettings.optimizer,
    "Unexpected optimizer settings",
  );
  assert.equal(
    settings?.evmVersion,
    policy.compilerSettings.evmVersion,
    "Unexpected EVM target",
  );
  assert.equal(
    settings?.viaIR ?? false,
    policy.compilerSettings.viaIR,
    "Unexpected IR pipeline",
  );
  assert.equal(
    settings?.metadata?.bytecodeHash,
    "none",
    "Unexpected bytecode metadata hash",
  );
  assert.equal(
    settings?.metadata?.appendCBOR,
    false,
    "Unexpected CBOR metadata trailer",
  );
}
