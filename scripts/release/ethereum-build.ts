/** Offline build evidence for an Ethereum source candidate. No signer or RPC. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Interface, ZeroAddress, concat, dataLength, keccak256 } from "ethers";
import { sha256Hex, sizeProblems } from "../lib/deploy-plan.ts";
import {
  readEthereumCreations,
  readVerifierData,
} from "../lib/ethereum-creations.ts";
import { assertCurrentGasSources } from "../lib/measured-gas-sources.ts";
import { constructors } from "./ethereum-creations.ts";

const root = new URL("../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root));
const checkout = fileURLToPath(root);
const artifacts = await readEthereumCreations(checkout);
const tables = await readVerifierData(checkout);
const measured = JSON.parse(read("config/measured-gas.json").toString());
await assertCurrentGasSources(checkout, measured.sources);

// Substitute fixed-width addresses only to measure the encoded arguments.
// Ordinary code templates may have immutables, which preserve their length.
// Data contracts return the full table from the constructor.
const args = constructors(() => ZeroAddress);
assert.equal(artifacts.size, Object.keys(args).length);
const creations = Object.entries(args).map(([name, addresses]) => {
  const artifact = artifacts.get(name);
  assert.ok(artifact, name);
  const creation = artifact.bytecode.object;
  const data = tables.get(name);
  const runtime = data ?? artifact.deployedBytecode.object;
  const initcode = concat([
    creation,
    new Interface(artifact.abi).encodeDeploy(addresses),
  ]);
  assert.ok(dataLength(runtime) > 0, name);
  assert.deepEqual(sizeProblems(name, { initcode, runtime }), []);
  return {
    name,
    creationKeccak256: keccak256(creation),
    initcodeBytes: dataLength(initcode),
    runtimeBytes: dataLength(runtime),
    dataCodeHash: data && keccak256(data),
  };
});

const batch = "seal-pool/packages/contracts/test/fixtures/seal/batch/";
const key = read(batch + "root16.key");
const fixture = JSON.parse(read(batch + "batch.json").toString());
const constants = read(
  "seal-pool/packages/contracts/src/contracts/seal/verifiers/generated/RootTransact16P100Constants.sol",
).toString();
const profile = {
  slots: fixture.slots,
  queries: fixture.indices.length,
  queryPowBits: Number(constants.match(/constant POW_BITS = (\d+);/)?.[1]),
  prefixBytes: read(batch + "paths/root.prefix").length,
};
assert.deepEqual(profile, {
  slots: 16,
  queries: 22,
  queryPowBits: 24,
  prefixBytes: 86_180,
});
const manifest = read("releases/prover/seal-wasm/manifest.json");
const report = {
  version: read("VERSION").toString().trim(),
  root: profile,
  rootKeySha256: sha256Hex(key),
  proverManifestSha256: sha256Hex(manifest),
  gasSourceDigest: measured.sources.digest,
  creations,
};
console.log(JSON.stringify(report, null, 2));
