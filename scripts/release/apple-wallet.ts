import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "../lib/deploy-plan.ts";
import { walletBuildRecord } from "../lib/wallet-inputs.ts";
import { checkEthereumWallet } from "./ethereum-wallet.ts";

/** Match the record stamped into the compiled library by src-tauri/build.rs. */
export function checkAppleExecutable(executable: Buffer, record: Buffer) {
  const marker = "seal-app-record:" + sha256Hex(record);
  const smoke = executable.includes(marker + ":smoke");
  assert.ok(
    smoke || executable.includes(marker + ":standard"),
    "The executable was compiled for a different UI build",
  );
  if (JSON.parse(record.toString()).target === "mainnet")
    assert.ok(!smoke, "The mainnet app contains the smoke test script");
}

/** A universal app has a separate copy of the wallet for each processor.
 * Inspect them independently so a current build cannot mask a stale one. */
export async function checkAppleBinary(
  path: string,
  platform: "MACOS" | "IOS" | "IOSSIMULATOR",
  minimum: string,
  record?: Buffer,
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
    if (record) checkAppleExecutable(await readFile(file), record);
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
  release: boolean,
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
    build.target === "testnet" || build.target === "mainnet",
    "Unknown app network",
  );
  if (release)
    assert.equal(build.target, "mainnet", "Cannot release a testnet app");
  const config = build.target + "-config.json";
  assert.equal(build.configUrl, "/" + config, "Wrong app configuration URL");
  const network = build.target === "mainnet" ? "ethereum" : "sepolia";
  const digest = sha256Hex(await readFile(join(site, config)));
  assert.equal(
    digest,
    build.files["config/" + network + "/" + config],
    "Wrong app configuration",
  );
  if (build.target === "mainnet") {
    const commit = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repository,
      encoding: "utf8",
    }).trim();
    const version = (
      await readFile(join(repository, "config/node-version"), "utf8")
    ).trim();
    await checkEthereumWallet(
      repository,
      site,
      {
        [walletBuildRecord]: sha256Hex(record),
        [config]: digest,
      },
      commit,
      { node: version, nodeUsed: process.versions.node },
    );
  }
  return {
    target: build.target,
    commit: build.commit,
    modified: build.sourceModified,
  };
}
