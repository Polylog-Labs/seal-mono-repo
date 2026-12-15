import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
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
