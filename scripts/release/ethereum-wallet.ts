import type { ReleaseManifest } from "./manifest.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sha256Hex } from "../lib/deploy-plan.ts";
import { mirrorDeployments } from "../lib/mirror.ts";
import {
  walletBuildRecord,
  walletCatalog,
  walletInputs,
  type WalletTarget,
} from "../lib/wallet-inputs.ts";

const config = "mainnet-config.json";
const source = "config/ethereum/" + config;
const networks = "networks-config.json";

/** Hosted builds keep both zero-pool previews. Only a live deployment
 * carries contract pins, as checked by catalogDeployments. */
export function singleEthereumDeployment(
  entries: ReleaseManifest["deployments"],
) {
  const live = entries.filter((entry) =>
    entry.deployments.some((deployment) => deployment.contracts.length > 0),
  );
  return (
    live.length === 1 &&
    live[0].path === config &&
    live[0].deployments.length === 1 &&
    live[0].deployments[0].chainId === 1
  );
}

/** A combined release has one ordered catalog and one byte-for-byte Sepolia
 * copy for the existing release audit. No other live deployment can be added. */
export function mainnetWalletInventory(
  entries: ReleaseManifest["deployments"],
  files: Record<string, string>,
) {
  if (!files[networks])
    return Boolean(files[config]) && singleEthereumDeployment(entries);
  const live = entries.filter((entry) =>
    entry.deployments.some((d) => d.contracts.length),
  );
  const combined = live.find((entry) => entry.path === networks);
  const testnet = live.find((entry) => entry.path === "testnet-config.json");
  return (
    !files[config] &&
    live.length === 2 &&
    combined?.sha256 === files[networks] &&
    combined.deployments.length === 3 &&
    [1, 8453, 11155111].every(
      (id, index) =>
        combined.deployments[index].chainId === id &&
        combined.deployments[index].contracts.length > 0,
    ) &&
    testnet !== undefined &&
    testnet.sha256 === files["testnet-config.json"] &&
    isDeepStrictEqual(testnet.deployments, [combined.deployments[2]])
  );
}

/** Match a wallet to the selected commit, including
 * deployment records that are intentionally absent from the public site. */
export function checkWalletSource(
  repository: string,
  target: WalletTarget,
  record: Buffer,
  commit: string | null,
  toolchain: { node: string | null; nodeUsed: string },
) {
  const git = (...args: string[]) =>
    execFileSync("git", ["--no-replace-objects", ...args], {
      cwd: repository,
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
    });
  assert.ok(
    commit && /^[0-9a-f]{40}$/.test(commit),
    "Expected a full release commit",
  );
  assert.equal(
    git("rev-parse", "HEAD").toString().trim(),
    commit,
    "Check out the wallet release commit",
  );
  assert.equal(
    git("status", "--porcelain", "--untracked-files=normal").length,
    0,
    "Use a clean release checkout",
  );
  const build = JSON.parse(record.toString());
  assert.equal(build.version, 1, "Unknown wallet build version");
  assert.equal(build.target, target, "Wrong wallet target");
  assert.equal(
    build.configUrl,
    "/" + target + "-config.json",
    "Wrong wallet URL",
  );
  assert.equal(build.commit, commit, "Wrong wallet commit");
  assert.equal(
    build.sourceTree,
    git("rev-parse", "HEAD^{tree}").toString().trim(),
    "Wrong wallet tree",
  );
  assert.equal(build.sourceModified, false, "Uncommitted wallet build");
  assert.equal(
    typeof build.depositScreening,
    "boolean",
    "Missing screening selection",
  );

  const inputs = new Map(
    walletInputs(target).map((path) => [
      path,
      git("cat-file", "blob", commit + ":" + path),
    ]),
  );
  const node = inputs.get("config/node-version")!.toString().trim();
  assert.equal(toolchain.node, node, "Wrong release Node pin");
  assert.equal(toolchain.nodeUsed, node, "Wrong release Node version");
  assert.equal(build.node, "v" + node, "Wrong wallet Node version");
  assert.deepEqual(
    build.files,
    Object.fromEntries(
      Array.from(inputs, ([name, bytes]) => [name, sha256Hex(bytes)]),
    ),
    "Wallet inputs differ from the release commit",
  );
  return inputs;
}

export async function checkEthereumWallet(
  repository: string,
  site: string,
  files: Record<string, string>,
  commit: string | null,
  toolchain: { node: string | null; nodeUsed: string },
) {
  assert.ok(files[walletBuildRecord], "Missing Ethereum wallet build record");
  const bytes = await readFile(join(site, walletBuildRecord));
  assert.equal(
    sha256Hex(bytes),
    files[walletBuildRecord],
    "Wallet build record changed",
  );
  const inputs = checkWalletSource(
    repository,
    files[networks] ? "networks" : "mainnet",
    bytes,
    commit,
    toolchain,
  );
  if (files[networks]) {
    assert.equal(
      files[networks],
      sha256Hex(walletCatalog((path) => inputs.get(path)!)),
      "Wallet network catalog differs from the release commit",
    );
    assert.equal(
      files["testnet-config.json"],
      sha256Hex(inputs.get("config/sepolia/testnet-config.json")!),
      "Sepolia configuration differs from the release commit",
    );
    return;
  }
  // The mirror packager removes the fixed relayer key for onion routing.
  // Reconstruct its precise representation using only the committed catalog.
  const catalog = inputs.get(source)!;
  const expected = files["mirror.json"]
    ? JSON.stringify(
        mirrorDeployments(JSON.parse(catalog.toString())),
        null,
        2,
      ) + "\n"
    : catalog;
  assert.equal(
    files[config],
    sha256Hex(expected),
    "Wallet config differs from the release commit",
  );
}
