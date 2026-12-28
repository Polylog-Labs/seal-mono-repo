import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { listingFile } from "../../lib/ethereum-listings.ts";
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
    import { existsSync, readFileSync, writeFileSync } from "node:fs";
    const { SEAL_DEPLOYER_PRIVATE_KEY: key, DEPLOYER_KEY, UNRELATED } = process.env;
    if (DEPLOYER_KEY || process.env.SEAL_TESTNET_PRIVATE_KEY || UNRELATED || (key && key !== "0x" + "12".repeat(32))) process.exit(14);
    if (process.env.FAILURE && (!existsSync("tried") || process.env.REPEAT)) {
      writeFileSync("tried", "yes");
      console.error(process.env.FAILURE);
      process.exit(1);
    }
    if (process.argv.includes("--site")) {
      const site = process.argv[process.argv.indexOf("--site") + 1];
      const core = process.argv[process.argv.indexOf("--directory") + 1];
      const args = process.argv.slice(2);
      const config = readFileSync(site, "utf8");
      if (key || args.includes("--broadcast") || args.includes("--margin")) process.exit(15);
      writeFileSync(core + "/finalizer.json", JSON.stringify({ site, args }));
      if (process.env.FINALIZER_FAIL) process.exit(1);
      if (!process.env.NO_WALLET)
        writeFileSync(core + "/mainnet-config.json", config, { flag: "wx" });
    }
    if (process.env.PROGRESS) {
      console.error("Waiting for gas.");
      const count = process.argv.includes("--margin") ? 4 : 18;
      for (let n = 1; n <= count; n++) {
        if (n > 1) console.error("Submitted Contract" + n + " 0x" + "e".repeat(64));
        console.error("Verified Contract" + n + " at 0x" + n.toString(16).padStart(40, "0")
          + " in block " + (1000 + n) + ". Spent 0.0" + n + " of 1.0 ETH.");
      }
    }
    if (process.env.PAUSE) await new Promise(resolve => setTimeout(resolve, 80));
    process.exitCode = Number(process.env.DRIVER_STATUS ?? "0");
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

test("Make prints the original Safe file for one chain without loading the deployer", (t) => {
  const f = fixture(t);
  mkdirSync(join(f.root, ".env"));
  const runs = join(f.root, ".local/share/seal-mainnet", release.slice(0, 9));
  for (const [network, command, variable] of [
    ["ethereum", "output-l1-json", "ETH_RUN"],
    ["base", "output-base-json", "BASE_RUN"],
  ] as const) {
    const dir = join(runs, network);
    const file = join(dir, "safe-launch.json");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "deployment-journal.json"), dummy);
    const p = productionProfile(network);
    const batch = listingFile(
      "0x" + "23".repeat(20),
      p.poolManager,
      p.positions,
      p.chainId,
    );
    for (const invalid of [
      undefined,
      dummy,
      JSON.stringify({ ...batch, chainId: network === "base" ? "1" : "8453" }),
    ]) {
      if (invalid) writeFileSync(file, invalid);
      const r = f.make(command);
      assert.notEqual(r.status, 0);
      assert.equal(r.stdout, "");
      assert.match(r.stderr, /safe-launch\.json/);
    }
    const bytes = JSON.stringify(batch, null, 2) + "\n";
    writeFileSync(file, bytes);
    const printed = f.make(command);
    assert.equal(printed.status, 0, printed.stderr);
    assert.equal(printed.stdout, bytes);
    const custom = join(f.root, network + " custom");
    mkdirSync(custom);
    writeFileSync(join(custom, "safe-launch.json"), JSON.stringify(batch));
    const override = f.make(command, { [variable]: custom });
    assert.equal(override.status, 0, override.stderr);
    assert.equal(override.stdout, JSON.stringify(batch));
  }
  assert.ok(!existsSync(f.checkout));
  assert.ok(!existsSync(f.trace));
});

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

test("unavailable fee data preserves the plan, and a failed preflight never gets a quote", (t) => {
  const f = fixture(t);
  // The offline driver has no fee oracle or release libraries.
  const result = f.make("preflight-base");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /ETH estimate unavailable/);
  assert.doesNotMatch(result.stderr, /MODULE_NOT_FOUND|Estimated spend/);
  assert.equal(
    JSON.parse(result.stdout.trim().split("\n").at(-1)!).signer,
    false,
  );
  const failed = f.make("preflight-ethereum", { DRIVER_STATUS: "1" });
  assert.notEqual(failed.status, 0);
  assert.doesNotMatch(failed.stderr, /ETH estimate|Estimated spend/);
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

test("margin preflight prepares a missing wallet with the keyless pinned finalizer once", (t) => {
  const f = fixture(t);
  for (const name of ["base", "ethereum"]) {
    const core = join(f.root, "run for " + name);
    const target = "preflight-" + name + "-margin";
    const privateRpc = "https://private.example/operator";
    const env = {
      [name === "base" ? "BASE_RUN" : "ETH_RUN"]: core,
      SEAL_DEPLOYER_PRIVATE_KEY: dummy,
    };
    f.setFile(
      "DEPLOYER_KEY=" +
        dummy +
        "\n" +
        name.toUpperCase() +
        "_MAINNET_RPC=" +
        privateRpc,
    );
    mkdirSync(core);
    for (const file of ["deployment-candidate.json", "safe-launch.json"]) {
      assert.match(f.make(target, env).stderr, new RegExp(file));
      writeFileSync(join(core, file), "{}");
    }
    const run = f.success(target, env);
    const wallet = join(core, "mainnet-config.json");
    const { site, args } = JSON.parse(
      readFileSync(join(core, "finalizer.json"), "utf8"),
    );
    assert.deepEqual(args, [
      "--directory",
      core,
      "--finalize",
      "--nonce",
      "0",
      "--site",
      site,
    ]);
    assert.ok(!existsSync(site));
    assert.deepEqual(JSON.parse(readFileSync(wallet, "utf8")), {
      rpcUrl: "https://" + name + "-rpc.publicnode.com",
      relayerUrl: "https://intent.sealpool.app",
    });
    assert.equal(run.rpc, privateRpc);
    assert.equal(run.signer, false);
    assert.deepEqual(run.args, [
      "--margin",
      wallet,
      "--directory",
      core + "-margin",
    ]);
    assert.deepEqual(f.success(target, { ...env, FINALIZER_FAIL: "1" }), run);
  }
});

test("a failed or incomplete core finalization cannot produce a margin plan", (t) => {
  const f = fixture(t);
  const core = join(f.root, "saved core");
  mkdirSync(core);
  for (const file of ["deployment-candidate.json", "safe-launch.json"])
    writeFileSync(join(core, file), "{}");
  for (const flag of ["FINALIZER_FAIL", "NO_WALLET"]) {
    const result = f.make("preflight-base-margin", {
      BASE_RUN: core,
      [flag]: "1",
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Core finalization failed/);
    assert.doesNotMatch(result.stdout, /--margin/);
    assert.ok(!existsSync(join(core, "mainnet-config.json")));
    const { site } = JSON.parse(
      readFileSync(join(core, "finalizer.json"), "utf8"),
    );
    assert.ok(!existsSync(site));
  }
});

test("each margin stage uses the finalized wallet, its own plan, budget and reusable directory", (t) => {
  const f = fixture(t);
  for (const name of ["ethereum", "base"] as const) {
    const prefix = name === "ethereum" ? "ETH" : "BASE";
    const core = join(f.root, ".local/share/seal-mainnet/4a4b59019", name);
    const wallet = join(core, "mainnet-config.json");
    const dir = core + "-margin";
    mkdirSync(core, { recursive: true });
    writeFileSync(wallet, "finalized input");
    const plan =
      name === "ethereum"
        ? "f082e8b2dadb8e7b70dfd4d9f0d8aee5567dbba55a0e9b4f4a1857186717e93f"
        : "8355d9a62e499565df960618bbb13070cc3e1b6ded0c8d01aba5c10b31815df1";
    f.setFile(
      `DEPLOYER_KEY=${dummy}\n${prefix}_BUDGET_ETH=2\n${prefix}_MARGIN_BUDGET_ETH=0.003\n`,
    );
    const run = (action: string) =>
      f.success(`${action}-${name}-margin`, {
        SEAL_TESTNET_PRIVATE_KEY: dummy,
        SEAL_DEPLOYER_PRIVATE_KEY: dummy,
      });
    const preflight = run("preflight");
    assert.deepEqual(preflight.args, ["--margin", wallet, "--directory", dir]);
    assert.equal(preflight.signer, false);
    const deployment = run("deploy");
    assert.deepEqual(deployment.args, [
      ...preflight.args,
      "--broadcast",
      "--plan-sha256",
      plan,
      "--budget",
      "0.003",
    ]);
    assert.equal(deployment.signer, true);
    assert.deepEqual(run("deploy"), deployment);
    mkdirSync(dir);
    writeFileSync(join(dir, "margin-receipts.json"), "{}");
    for (const action of ["verify", "finalize"]) {
      const check = run(action);
      assert.equal(check.signer, false);
      assert.deepEqual(check.args, [
        "--margin",
        wallet,
        "--" + action,
        "--directory",
        dir,
      ]);
    }
    assert.equal(readFileSync(wallet, "utf8"), "finalized input");
  }
});

test("margin rejects missing inputs, core directory aliases and missing independent approvals", (t) => {
  const f = fixture(t);
  f.setFile(`DEPLOYER_KEY=${dummy}\nBASE_BUDGET_ETH=1`);
  const core = join(f.root, "custom core");
  const alias = join(f.root, "same core");
  const env = {
    BASE_RUN: core,
    BASE_MARGIN_RUN: join(f.root, "existing margin"),
  };
  const deploy = (overrides = {}) =>
    f.make("deploy-base-margin", { ...env, ...overrides });
  assert.match(deploy().stderr, /finalize the core first/);
  mkdirSync(core);
  writeFileSync(join(core, "mainnet-config.json"), "{}");
  symlinkSync(core, alias, "dir");
  for (const path of [core, alias])
    assert.match(
      deploy({ BASE_MARGIN_RUN: path }).stderr,
      /separate BASE_MARGIN_RUN/,
    );
  assert.match(f.make("finalize-base-margin", env).stderr, /margin-receipts/);
  assert.match(deploy().stderr, /BASE_MARGIN_BUDGET_ETH/);
  assert.match(deploy({ BASE_MARGIN_PLAN: "wrong" }).stderr, /planSha256/);
  const plan = { BASE_MARGIN_PLAN: "cc".repeat(32) };
  assert.match(deploy(plan).stderr, /BASE_MARGIN_BUDGET_ETH/);
  assert(!existsSync(f.trace));
  const result = f.success("deploy-base-margin", {
    ...env,
    ...plan,
    BASE_MARGIN_BUDGET_ETH: "0.1",
  });
  assert.equal(result.args[1], join(core, "mainnet-config.json"));
  assert.equal(result.args[3], env.BASE_MARGIN_RUN);
  assert.equal(
    result.args[result.args.indexOf("--plan-sha256") + 1],
    plan.BASE_MARGIN_PLAN,
  );
});

test("Make streams verified costs and addresses, counts replays and only reports success on a clean exit", (t) => {
  const f = fixture(t);
  const core = join(f.root, "pool");
  mkdirSync(core);
  writeFileSync(join(core, "mainnet-config.json"), "{}");
  f.setFile(
    `DEPLOYER_KEY=${dummy}\nETH_BUDGET_ETH=1\nETH_MARGIN_BUDGET_ETH=1\nETH_MARGIN_PLAN=${"ab".repeat(32)}`,
  );
  const env = { ETH_RUN: core, PROGRESS: "1" };
  for (const [target, count] of [
    ["deploy-ethereum", 18],
    ["deploy-ethereum-margin", 4],
  ] as const) {
    const r = f.make(target, env);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /Waiting for gas/);
    assert.ok(r.stderr.includes(`[1/${count}] Verified Contract1`));
    assert.ok(r.stderr.includes(`[2/${count}] Submitted Contract2`));
    assert.match(
      r.stderr,
      count === 18
        ? /listing events.*safe-launch.json/
        : /saving margin-receipts.json/,
    );
    assert.ok(
      r.stderr.includes(
        `${count} creation transactions verified. Spent 0.0${count} of 1.0 ETH.`,
      ),
    );
    assert.ok(r.stderr.includes("Contract1  0x" + "0".repeat(39) + "1"));
  }
  const failed = f.make("deploy-ethereum", { ...env, DRIVER_STATUS: "1" });
  assert.notEqual(failed.status, 0);
  assert.doesNotMatch(failed.stderr, /Deployment complete/);
  assert.match(failed.stderr, /original run directory/);
});

test("Make retries only recoverable failures with an unchanged journal and shows progress after 18/18", (t) => {
  const f = fixture(t);
  f.setFile(`DEPLOYER_KEY=${dummy}\nETH_BUDGET_ETH=0.01`);
  const run = join(f.root, "run");
  mkdirSync(run);
  const journal = join(run, "deployment-journal.json");
  // Accelerate timers only in the disposable launcher, without a live CLI flag.
  const clock = join(f.root, "clock.mjs");
  writeFileSync(
    clock,
    `
    import timers from "node:timers/promises";
    import { syncBuiltinESMExports } from "node:module";
    import { writeFileSync } from "node:fs";
    if (process.argv[1].endsWith("/mainnet.ts")) {
      const interval = global.setInterval;
      global.setInterval = fn => interval(fn, 10);
      timers.setTimeout = async () => {
        if (process.env.CHANGE) writeFileSync(process.env.CHANGE, "changed");
        if (process.env.CANCEL) process.emit("SIGINT", "SIGINT");
      };
      syncBuiltinESMExports();
    }
  `,
  );
  const attempt = (reason: string, options: Record<string, string> = {}) =>
    f.make("deploy-ethereum", {
      ETH_RUN: run,
      NODE_OPTIONS: "--import=" + pathToFileURL(clock).href,
      FAILURE: "ethereum deployment stopped while " + reason,
      ...options,
    });
  const estimate =
    "signing or confirming ConvertAdapter. Contract call or gas estimate reverted.";
  const preSend =
    "rechecking gas, budget and account state for DepositAdapter. Contract call or gas estimate reverted.";
  const rpc =
    "confirming the full deployment and listing state. RPC unavailable. Retry with the same deployment directory.";
  const missing = attempt(estimate);
  assert.notEqual(missing.status, 0);
  assert.doesNotMatch(missing.stderr, /Retry 1/);
  writeFileSync(journal, "original");
  rmSync(join(f.checkout, "tried"));
  const ok = attempt(preSend, { PROGRESS: "1", PAUSE: "1" });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stderr, /Retry 1\/3 in 15s/);
  assert.match(ok.stderr, /18\/18 verified, \d+s elapsed.*Rechecking receipts/);
  assert.match(ok.stderr, /Deployment complete/);
  assert.ok(ok.stdout.includes(run));
  for (const failure of [estimate, rpc]) {
    const result = attempt(failure, { REPEAT: "1" });
    assert.notEqual(result.status, 0);
    assert.deepEqual(
      [...result.stderr.matchAll(/Retry \d\/3 in (\d+)s/g)].map((m) => m[1]),
      ["15", "30", "60"],
    );
  }
  for (const failure of [
    "signing or confirming SealPool: SealPool reverted (0x123)",
    "submitting SealPool. Contract call or gas estimate reverted.",
    "signing or confirming SealPool: Unexpected deployer nonce.",
    "signing or confirming SealPool: Step exceeds the cumulative deployment budget: SealPool",
  ]) {
    const result = attempt(failure, { REPEAT: "1" });
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.stderr, /Retry 1/);
  }
  const cancel = attempt(rpc, { REPEAT: "1", CANCEL: "1" });
  assert.notEqual(cancel.status, 0);
  assert.doesNotMatch(cancel.stderr, /Retry 2/);
  const changed = attempt(estimate, { REPEAT: "1", CHANGE: journal });
  assert.notEqual(changed.status, 0);
  assert.match(changed.stderr, /journal changed/);
  assert.doesNotMatch(changed.stderr, /Retry 2/);
});
