import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "../lib/deploy-plan.ts";
import { walletBuildRecord, walletCatalog } from "../lib/wallet-inputs.ts";
import { checkWalletSource } from "./ethereum-wallet.ts";

export type AppleBuild = "development" | "mainnet" | "sepolia";

/** Match the record stamped into the compiled library by src-tauri/build.rs. */
export function checkAppleExecutable(
  executable: Buffer,
  record: Buffer,
  distribution = false,
) {
  const marker = "seal-app-record:" + sha256Hex(record);
  const smoke = executable.includes(marker + ":smoke");
  assert.ok(
    smoke || executable.includes(marker + ":standard"),
    "The executable was compiled for a different UI build",
  );
  if (distribution || JSON.parse(record.toString()).target !== "testnet")
    assert.ok(!smoke, "The distribution app contains the smoke test script");
}

/** A universal app has a separate copy of the wallet for each processor.
 * Inspect them independently so a current build cannot mask a stale one. */
export async function checkAppleBinary(
  path: string,
  platform: "MACOS" | "IOS" | "IOSSIMULATOR",
  minimum: string,
  record?: Buffer,
  distribution = false,
) {
  async function check(file: string, arch: string) {
    const version = execFileSync("xcrun", ["vtool", "-show-build", file], {
      encoding: "utf8",
    });
    assert.equal(
      version.match(/^\s+platform\s+(\S+)/m)?.[1],
      platform,
      "Wrong Apple platform for " + arch,
    );
    assert.equal(
      version.match(/^\s+minos\s+(\S+)/m)?.[1],
      minimum,
      "Minimum OS differs in executable for " + arch,
    );
    // A simulator's debug launcher can have a separate library with the UI.
    if (record)
      checkAppleExecutable(await readFile(file), record, distribution);
  }
  const arches = execFileSync("lipo", ["-archs", path], { encoding: "utf8" })
    .trim()
    .split(/\s+/);
  if (arches.length === 1) return check(path, arches[0]);
  const dir = await mkdtemp(join(tmpdir(), "seal-apple-"));
  try {
    for (const arch of arches) {
      const slice = join(dir, "slice");
      execFileSync("lipo", [path, "-thin", arch, "-output", slice]);
      await check(slice, arch);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Compare the packaged record with the UI just built, then check the
 * production inputs against Git with the same rules as the hosted wallet. */
export async function checkAppleWallet(
  repository: string,
  site: string,
  packagedRecord: Buffer,
  mode: AppleBuild,
) {
  const record = await readFile(join(site, walletBuildRecord));
  assert.ok(
    record.equals(packagedRecord),
    "The app and UI build records differ",
  );
  const build = JSON.parse(record.toString());
  assert.equal(build.version, 1, "Unknown app build record");
  assert.equal(build.shell, "app", "Expected the native app UI");
  assert.equal(
    build.entry,
    sha256Hex(await readFile(join(site, "index.html"))),
    "App entry page differs from the build record",
  );
  assert.equal(
    build.depositScreening,
    false,
    "The app has no hosted screening endpoint",
  );
  assert.ok(
    build.target === "testnet" ||
      build.target === "mainnet" ||
      build.target === "networks",
    "Unknown app network",
  );
  if (mode === "mainnet")
    assert.ok(
      build.target === "mainnet" || build.target === "networks",
      "Expected a mainnet build. For the testnet release, use --sepolia",
    );
  if (mode === "sepolia")
    assert.equal(build.target, "testnet", "Expected a Sepolia release");
  const config = build.target + "-config.json";
  assert.equal(build.configUrl, "/" + config, "Wrong app configuration URL");
  const deployment = await readFile(join(site, config));
  if (build.target !== "networks") {
    const network = build.target === "mainnet" ? "ethereum" : "sepolia";
    assert.equal(
      sha256Hex(deployment),
      build.files["config/" + network + "/" + config],
      "Wrong app configuration",
    );
  }
  if (mode === "sepolia") {
    assert.equal(
      build.appDistribution,
      true,
      "Build with --app-distribution for Sepolia",
    );
    const sepolia = JSON.parse(deployment.toString());
    assert.equal(sepolia.chainId, 11155111, "Expected Ethereum Sepolia");
    assert.equal(sepolia.local, false, "Cannot distribute a local network");
    assert.ok(
      !sepolia.preview && !sepolia.fork,
      "Expected a live Sepolia deployment",
    );
  }
  if (mode === "sepolia" || build.target !== "testnet") {
    const commit = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repository,
      encoding: "utf8",
    }).trim();
    const version = (
      await readFile(join(repository, "config/node-version"), "utf8")
    ).trim();
    const inputs = checkWalletSource(repository, build.target, record, commit, {
      node: version,
      nodeUsed: process.versions.node,
    });
    if (build.target === "networks")
      assert.ok(
        deployment.equals(walletCatalog((path) => inputs.get(path)!)),
        "App network catalog differs from the release commit",
      );
  }
  return {
    target: build.target,
    commit: build.commit,
    modified: build.sourceModified,
  };
}
