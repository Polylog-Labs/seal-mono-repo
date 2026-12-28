import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { productionProfile } from "../../lib/production-profile.ts";
import { installCachedForge, installLauncher } from "./make-fixture.ts";

const release = "4a4b590191cab4983f159ade130e464811d39dc5";
const dummy = "12".repeat(32);

// Exercise Make and the actual launcher. Only a disposable, offline driver exists
// in the fixture. No real key, RPC, checkout or deployment directory is involved.
function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "seal deploy ")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = (name: string) => join(root, name);
  installLauncher(root, "mainnet.ts");
  const trace = path("trace");
  for (const [command, body] of Object.entries({
    git: `case "$1" in
      --version) echo 'git version 2.45.2' ;;
      cat-file) test "$3" = "${release}^{commit}" && exit "\${RELEASE_STATUS:-0}" ;;
      worktree)
        test "$2" = add && test "$3" = --detach || exit 11
        mkdir -p "$4/.git" "$4/scripts/deploy"
        echo "$5" > "$4/.git/HEAD"
        cp driver.ts "$4/scripts/deploy/base.ts"
        cp driver.ts "$4/scripts/deploy/ethereum.ts" ;;
      rev-parse) cat .git/HEAD ;;
      status) if test -f dirty; then echo dirty; fi ;;
      *) exit 12 ;;
    esac`,
    just: `case "$1" in
      --version) echo "just \${JUST_VERSION:-1.59.0}" ;;
      check-launch-freeze) exit "\${FREEZE_STATUS:-0}" ;;
      install) mkdir -p node_modules && touch node_modules/.package-lock.json ;;
      build-contracts) test "$(forge --version)" = "forge Version: 1.5.1-stable" ;;
      *) exit 13 ;;
    esac`,
    python3: `echo 3.12; exit "\${PYTHON_STATUS:-0}"`,
    npm: `echo 10; exit "\${NPM_STATUS:-0}"`,
  })) {
    writeFileSync(
      path(command),
      `#!/bin/sh
set -eu
test -z "\${DEPLOYER_KEY-}\${SEAL_DEPLOYER_PRIVATE_KEY-}\${SEAL_TESTNET_PRIVATE_KEY-}\${UNRELATED-}" || exit 10
echo "${command} $1" >> "$HOME/trace"
${body}
`,
      { mode: 0o700 },
    );
  }
  writeFileSync(
    path("driver.ts"),
    `
    const { SEAL_DEPLOYER_PRIVATE_KEY: key, DEPLOYER_KEY, UNRELATED } = process.env;
    if (DEPLOYER_KEY || UNRELATED || (key && key !== "0x" + "12".repeat(32))) process.exit(14);
    console.log(JSON.stringify({
      driver: process.argv[1], args: process.argv.slice(2), signer: !!key,
      rpc: process.env.BASE_MAINNET_RPC ?? process.env.ETHEREUM_MAINNET_RPC,
    }));
  `,
  );
  function make(target: string, env: Record<string, string> = {}) {
    const r = spawnSync("make", [target], {
      cwd: root,
      encoding: "utf8",
      env: {
        HOME: root,
        PATH: [root, dirname(process.execPath), process.env.PATH].join(":"),
        ...env,
      },
      timeout: 15_000,
    });
    assert.ifError(r.error);
    assert.ok(![r.stdout, r.stderr].join("").includes(dummy));
    return r;
  }
  function success(target: string, env?: Record<string, string>) {
    const r = make(target, env);
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout.trim().split("\n").at(-1)!);
  }
  return {
    make,
    success,
    root,
    trace,
    setFile: (contents: string) => writeFileSync(path(".env"), contents),
    checkout: path(".local/deploy-" + release.slice(0, 9)),
  };
}

test("the laptop check needs no key, package install, release checkout or network driver", (t) => {
  const f = fixture(t);
  mkdirSync(join(f.root, ".env")); // Reading this as a file would fail.
  const result = f.make("check-deploy", {
    DEPLOYER_KEY: dummy,
    SEAL_DEPLOYER_PRIVATE_KEY: dummy,
    SEAL_TESTNET_PRIVATE_KEY: dummy,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Laptop checks passed/);
  assert.match(result.stdout, /make preflight-sepolia/);
  assert.match(readFileSync(f.trace, "utf8"), /just check-launch-freeze/);
  assert(!existsSync(f.checkout));
  assert(!existsSync(join(f.root, "node_modules")));
});

test("the laptop check reports missing tools and history, and propagates a failed freeze check", (t) => {
  const f = fixture(t);
  const bad = f.make("check-deploy", {
    RELEASE_STATUS: "1",
    JUST_VERSION: "1.1.0",
    PYTHON_STATUS: "1",
    NPM_STATUS: "1",
    FORGE_VERSION: "1.11.0",
  });
  assert.notEqual(bad.status, 0);
  for (const message of [
    "full clone",
    "just 1.59.0",
    "Python 3",
    "npm",
    "foundryup --install 1.5.1",
  ])
    assert.ok(bad.stderr.includes(message), bad.stderr);
  assert.doesNotMatch(bad.stdout, /checks passed/);
  assert.notEqual(f.make("check-deploy", { FREEZE_STATUS: "1" }).status, 0);
  writeFileSync(join(f.root, "config/node-version"), "22.0.1");
  assert.match(f.make("check-deploy").stderr, /Use Node.js 22.0.1/);
});

test("Make selects an installed pinned Forge for the check and mainnet builds, checking the binary itself", (t) => {
  const f = fixture(t);
  const env = { FORGE_VERSION: "1.11.0" };
  const home = join(f.root, ".foundry");
  installCachedForge(home, "1.5.10");
  assert.notEqual(f.make("preflight-ethereum", env).status, 0);
  assert(!existsSync(f.checkout));
  installCachedForge(home);
  const check = f.make("check-deploy", env);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /Using Forge 1\.5\.1/);
  assert.equal(f.success("preflight-ethereum", env).signer, false);
  f.setFile(`DEPLOYER_KEY=${dummy}\nBASE_BUDGET_ETH=0.01`);
  assert.equal(f.success("deploy-base", env).signer, true);
});

test("Make pins both networks to the reviewed plans and reuses each run", (t) => {
  const f = fixture(t);
  f.setFile(`DEPLOYER_KEY="0x${dummy}"
UNRELATED=private
BASE_MAINNET_RPC=https://base.invalid
ETHEREUM_MAINNET_RPC=https://ethereum.invalid
ETH_BUDGET_ETH=0.02
BASE_BUDGET_ETH=0.001
`);
  for (const name of ["base", "ethereum"] as const) {
    const call = f.success("deploy-" + name);
    assert.equal(
      call.driver,
      join(f.checkout, "scripts/deploy/" + name + ".ts"),
    );
    assert.equal(call.signer, true);
    assert.equal(call.rpc, "https://" + name + ".invalid");
    assert.deepEqual(call.args, [
      "--directory",
      join(f.root, ".local/share/seal-mainnet/4a4b59019", name),
      "--broadcast",
      "--plan-sha256",
      productionProfile(name).planSha256(release),
      "--budget",
      name === "base" ? "0.001" : "0.02",
    ]);
    assert.deepEqual(f.success("deploy-" + name), call);
  }
  const trace = readFileSync(f.trace, "utf8");
  assert.equal(trace.match(/git worktree/g)?.length, 1);
  assert.equal(trace.match(/just install/g)?.length, 1);
  assert.equal(trace.match(/just check-launch-freeze/g)?.length, 4);
});

test("preflight is read-only even with keys in the environment and .env", (t) => {
  const f = fixture(t);
  assert.equal(f.success("preflight-ethereum").signer, false);
  f.setFile(`DEPLOYER_KEY=${dummy}\nBASE_BUDGET_ETH=0.001\nUNRELATED=secret\n`);
  const result = f.success("preflight-base", {
    DEPLOYER_KEY: dummy,
    SEAL_DEPLOYER_PRIVATE_KEY: dummy,
  });
  assert.equal(result.signer, false);
  assert.deepEqual(result.args, []);
});

test("invalid keys and missing or invalid budgets fail before any build or signing", (t) => {
  const f = fixture(t);
  assert.match(
    f.make("deploy-base", { SEAL_DEPLOYER_PRIVATE_KEY: dummy }).stderr,
    /DEPLOYER_KEY/,
  );
  f.setFile("DEPLOYER_KEY=wrong");
  assert.match(f.make("deploy-ethereum").stderr, /DEPLOYER_KEY/);
  for (const value of ["", "0", "-1", "1e2", "0.0000000000000000001"]) {
    f.setFile(`DEPLOYER_KEY=${dummy}\nBASE_BUDGET_ETH=${value}`);
    const result = f.make("deploy-base");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /BASE_BUDGET_ETH/);
  }
  assert(!existsSync(f.trace));
});

test("a prior run directory is honored and a dirty or inconsistent release stops deployment", (t) => {
  const f = fixture(t);
  f.setFile("DEPLOYER_KEY=" + dummy);
  const overrides = {
    BASE_RUN: join(f.root, "existing run"),
    BASE_BUDGET_ETH: "0.01",
  };
  assert.equal(f.success("deploy-base", overrides).args[1], overrides.BASE_RUN);
  assert.notEqual(
    f.make("deploy-base", { ...overrides, FREEZE_STATUS: "1" }).status,
    0,
  );
  writeFileSync(join(f.checkout, "dirty"), "");
  assert.match(f.make("deploy-base", overrides).stderr, /clean checkout/);
  rmSync(join(f.checkout, "dirty"));
  writeFileSync(join(f.checkout, ".git/HEAD"), "other commit");
  assert.match(f.make("deploy-base", overrides).stderr, /clean checkout/);
});
