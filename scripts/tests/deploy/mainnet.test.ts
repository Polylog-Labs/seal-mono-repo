import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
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

const release = "4a4b590191cab4983f159ade130e464811d39dc5";
const dummy = "12".repeat(32);

// Exercise Make and the actual launcher. Only a disposable, offline driver exists
// in the fixture. No real key, RPC, checkout or deployment directory is involved.
function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "seal deploy ")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = (name: string) => join(root, name);
  mkdirSync(path("scripts/deploy"), { recursive: true });
  for (const name of ["Makefile", "scripts/deploy/mainnet.ts"])
    copyFileSync(new URL("../../../" + name, import.meta.url), path(name));
  const trace = path("trace");
  for (const [command, body] of Object.entries({
    git: `case "$1" in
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
      check-launch-freeze) exit "\${FREEZE_STATUS:-0}" ;;
      install) mkdir -p node_modules && touch node_modules/.package-lock.json ;;
      build-contracts) ;;
      *) exit 13 ;;
    esac`,
  })) {
    writeFileSync(
      path(command),
      `#!/bin/sh
set -eu
test -z "\${DEPLOYER_KEY-}\${SEAL_DEPLOYER_PRIVATE_KEY-}\${UNRELATED-}" || exit 10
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
