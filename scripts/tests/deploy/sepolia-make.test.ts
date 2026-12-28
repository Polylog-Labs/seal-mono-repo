import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { installCachedForge, installLauncher } from "./make-fixture.ts";

const dummy = "12".repeat(32);

// Only the Makefile and launcher are real. No signing or RPC code is installed.
function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "seal sepolia ")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  installLauncher(root, "sepolia-make.ts");
  writeFileSync(
    join(root, "just"),
    `#!/bin/sh
set -eu
if env | grep -Eq '^(DEPLOYER_KEY|SEAL_TESTNET_PRIVATE_KEY|SEAL_DEPLOYER_PRIVATE_KEY|SEAL_SEPOLIA_RPC_URL|UNRELATED)='; then exit 10; fi
echo "$*" >> trace
case "$1" in
  check-launch-freeze) exit "\${CHECK_STATUS:-0}" ;;
  install) mkdir -p node_modules && touch node_modules/.package-lock.json ;;
  build-contracts) test "$(forge --version)" = "forge Version: 1.5.1-stable" ;;
  *) exit 11 ;;
esac
`,
    { mode: 0o700 },
  );
  writeFileSync(
    join(root, "scripts/deploy/sepolia.ts"),
    `const { SEAL_TESTNET_PRIVATE_KEY: key, SEAL_SEPOLIA_RPC_URL: rpc, DEPLOYER_KEY, SEAL_DEPLOYER_PRIVATE_KEY, UNRELATED } = process.env;
if (DEPLOYER_KEY || SEAL_DEPLOYER_PRIVATE_KEY || UNRELATED) process.exit(12);
if (key && key !== "0x" + "12".repeat(32)) process.exit(13);
console.log(JSON.stringify({ args: process.argv.slice(2), signer: !!key, rpc }));
process.exitCode = Number(process.env.DRIVER_STATUS ?? "0");
`,
  );

  function make(target: string, env: Record<string, string> = {}) {
    const result = spawnSync("make", [target], {
      cwd: root,
      env: {
        HOME: root,
        PATH: [root, dirname(process.execPath), process.env.PATH].join(":"),
        ...env,
      },
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.ifError(result.error);
    assert.ok(!(result.stdout + result.stderr).includes(dummy));
    return result;
  }
  function success(target: string, env?: Record<string, string>) {
    const result = make(target, env);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout.trim().split("\n").at(-1)!);
  }
  return {
    root,
    make,
    success,
    trace: join(root, "trace"),
    setFile: (contents: string) => writeFileSync(join(root, ".env"), contents),
  };
}

test("Sepolia Make targets select the installed pin under FOUNDRY_DIR without switching the default", (t) => {
  const f = fixture(t);
  const env = {
    FORGE_VERSION: "1.11.0",
    FOUNDRY_DIR: join(f.root, "my foundry"),
  };
  f.setFile("DEPLOYER_KEY=" + dummy);
  const missing = f.make("deploy-sepolia", env);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /foundryup --install 1\.5\.1/);
  assert(!existsSync(f.trace));
  installCachedForge(env.FOUNDRY_DIR);
  assert.equal(f.success("preflight-sepolia", env).signer, false);
  assert.equal(f.success("deploy-sepolia", env).signer, true);
});

test("Sepolia public preflight runs without a key and never forwards one", (t) => {
  const f = fixture(t);
  const check = { args: ["--public-preflight"], signer: false };
  assert.deepEqual(f.success("preflight-sepolia"), check);
  f.setFile(
    `DEPLOYER_KEY=${dummy}\nSEAL_SEPOLIA_RPC_URL=https://test.invalid\nUNRELATED=unused`,
  );
  const result = f.success("preflight-sepolia", {
    DEPLOYER_KEY: dummy,
    SEAL_TESTNET_PRIVATE_KEY: dummy,
    SEAL_DEPLOYER_PRIVATE_KEY: dummy,
    SEAL_SEPOLIA_RPC_URL: "https://other.invalid",
  });
  assert.deepEqual(result, { ...check, rpc: "https://test.invalid" });
});

test("Sepolia deploy uses the existing journal path on retries and honors SEPOLIA_RUN", (t) => {
  const f = fixture(t);
  f.setFile(`DEPLOYER_KEY="0x${dummy}"\nUNRELATED=unused`);
  const deploy = {
    args: [
      "--broadcast",
      "--directory",
      join(f.root, ".local/sepolia-release"),
    ],
    signer: true,
  };
  assert.notEqual(f.make("deploy-sepolia", { DRIVER_STATUS: "1" }).status, 0);
  assert.deepEqual(f.success("deploy-sepolia"), deploy);
  const trace = readFileSync(f.trace, "utf8").trim().split("\n");
  assert.deepEqual(trace, [
    "check-launch-freeze check-stark-prover",
    "install --ignore-scripts --no-audit --no-fund",
    "build-contracts --quiet",
    "check-launch-freeze check-stark-prover",
    "build-contracts --quiet",
  ]);
  f.setFile("DEPLOYER_KEY=" + dummy);
  assert.deepEqual(
    f.success("deploy-sepolia", { SEPOLIA_RUN: "existing run" }),
    {
      args: ["--broadcast", "--directory", join(f.root, "existing run")],
      signer: true,
    },
  );
});

test("missing or malformed .env keys, bad endpoints and failed checks stop Sepolia", (t) => {
  const f = fixture(t);
  assert.match(
    f.make("deploy-sepolia", {
      DEPLOYER_KEY: dummy,
      SEAL_TESTNET_PRIVATE_KEY: dummy,
    }).stderr,
    /DEPLOYER_KEY/,
  );
  f.setFile("DEPLOYER_KEY=wrong");
  assert.match(f.make("deploy-sepolia").stderr, /DEPLOYER_KEY/);
  f.setFile(
    `DEPLOYER_KEY=${dummy}\nSEAL_SEPOLIA_RPC_URL=http://localhost:8545`,
  );
  assert.match(f.make("deploy-sepolia").stderr, /HTTPS/);
  assert.ok(!existsSync(f.trace));
  f.setFile("DEPLOYER_KEY=" + dummy);
  const failure = f.make("deploy-sepolia", { CHECK_STATUS: "1" });
  assert.notEqual(failure.status, 0);
  assert.equal(
    readFileSync(f.trace, "utf8"),
    "check-launch-freeze check-stark-prover\n",
  );
  assert.doesNotMatch(failure.stdout, /"signer"/);
});
