/** Unsigned rehearsal evidence. No release envelope, signing digest or publishing path. */
import assert from "node:assert/strict";
import { isLoopback } from "../lib/deploy-chain.ts";
import { sha256Hex } from "../lib/deploy-plan.ts";
import type { verifyMainnetDeployment } from "../build/mainnet-deployment.ts";
import { ethereumPlanSha256 } from "../lib/ethereum-creations.ts";
import {
  hashBinary,
  hashSite,
  parseBinary,
  pinnedToolchain,
  releaseProver,
} from "./manifest.ts";

export function forkSource(git: (...args: string[]) => string) {
  assert.equal(
    git("status", "--porcelain"),
    "",
    "Build fork evidence from a clean checkout",
  );
  return {
    commit: git("rev-parse", "HEAD"),
    sourceTree: git("rev-parse", "HEAD^{tree}"),
  };
}

export async function ethereumForkManifest(
  site: string,
  source: ReturnType<typeof forkSource>,
  deployment: Awaited<ReturnType<typeof verifyMainnetDeployment>>,
  inputs: string[],
) {
  assert.ok(deployment.fork, "Expected a local Ethereum fork");
  assert.match(deployment.fork.hash, /^0x[0-9a-f]{64}$/i);
  assert.equal(
    deployment.target,
    "fork-" + deployment.fork.hash,
    "Wrong fork target",
  );
  assert.equal(deployment.commit, source.commit, "Wrong deployment commit");
  assert.equal(
    deployment.planSha256,
    ethereumPlanSha256(source.commit),
    "Wrong Ethereum deployment profile",
  );
  const hashed = await hashSite(site);
  assert.ok(hashed.files["index.html"], "Missing wallet entry point");
  assert.equal(
    hashed.files["mainnet-config.json"],
    deployment.records["mainnet-config.json"],
    "Built wallet differs from verified fork configuration",
  );
  const names = new Set<string>();
  const binaries = await Promise.all(
    inputs.map(async (input) => {
      const binary = parseBinary(input);
      assert.ok(binary.target, "Specify --binary NAME:TARGET=PATH");
      const id = binary.name + ":" + binary.target;
      assert.ok(!names.has(id), "Duplicate binary name and target");
      names.add(id);
      const result = await hashBinary(binary);
      assert.ok(result.bytes > 0, "Empty binary " + id);
      return result;
    }),
  );
  return {
    format: "seal-ethereum-fork-evidence",
    version: 1,
    ...source,
    toolchain: await pinnedToolchain(),
    deployment,
    site: {
      files: hashed.files,
      count: Object.keys(hashed.files).length,
      bytes: hashed.bytes,
      sha256sums: hashed.sums.digest,
    },
    prover: await releaseProver(hashed.files, true),
    binaries,
    missingBinaries: ["seal", "seal-intent-service", "seal-stark"].filter(
      (name) => !binaries.some((binary) => binary.name === name),
    ),
  };
}

/**
 * Bind the loopback wallet to a freshly reconstructed fork manifest. The
 * chain may advance between building the wallet and exercising a holder exit.
 * The original verification block must still belong to the same fork.
 */
export async function verifyServedFork(
  file: string,
  current: Awaited<ReturnType<typeof ethereumForkManifest>>,
  wallet: string,
  entrySha256: string,
  blockAt: (
    number: number,
  ) => Promise<{ number: number; hash: string | null } | null>,
  request: typeof fetch = fetch,
) {
  const url = new URL(wallet);
  assert.ok(
    isLoopback(wallet) &&
      ["http:", "https:"].includes(url.protocol) &&
      !url.username &&
      !url.password,
    "Use a loopback wallet",
  );
  const saved = JSON.parse(file);
  const at = saved.deployment?.verifiedAt;
  assert.ok(
    Number.isSafeInteger(at?.number) &&
      at.number >= current.deployment.checkpoint.number &&
      at.number <= current.deployment.verifiedAt.number,
    "Fork verification block is outside this run",
  );
  const block = await blockAt(at.number);
  assert.ok(
    block?.hash &&
      block.number === at.number &&
      block.hash === at.hash &&
      (at.number !== current.deployment.verifiedAt.number ||
        block.hash === current.deployment.verifiedAt.hash),
    "Fork verification block changed",
  );
  assert.deepEqual(
    saved,
    {
      ...current,
      deployment: {
        ...current.deployment,
        verifiedAt: { number: block.number, hash: block.hash },
      },
    },
    "Fork manifest differs from this checkout, deployment, site or binary set",
  );
  assert.equal(
    entrySha256,
    current.site.files["index.html"],
    "Wallet entry page differs from the build",
  );

  // Fetch only the inventory derived from the local build, never paths from
  // the supplied JSON. A missing script may return the SPA shell with HTTP 200.
  for (const [path, digest] of Object.entries(current.site.files)) {
    const asset = new URL(url.origin);
    asset.pathname = "/" + path.split("/").map(encodeURIComponent).join("/");
    const response = await request(asset, {
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    assert.ok(response.ok, "Missing served wallet file " + path);
    assert.equal(
      sha256Hex(new Uint8Array(await response.arrayBuffer())),
      digest,
      "Served wallet file differs from the build " + path,
    );
  }
  return {
    forkManifestSha256: sha256Hex(file),
    verifiedSiteFiles: current.site.count,
  };
}
