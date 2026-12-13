import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { affectedBy, changedFiles, checks, sites } from "../../ci/affected.ts";

test("release artifacts select the products that consume their bytes", () => {
  for (const file of [
    "releases/prover/seal-wasm/pkg/seal_wasm_bg.wasm",
    "releases/prover/seal-wasm/pkg-threads/seal_wasm_bg.wasm",
  ])
    assert.deepEqual(affectedBy(file).sites, ["web"], file);
  assert.deepEqual(
    affectedBy("releases/prover/seal-wasm/manifest.json").checks,
    ["web"],
  );
  assert.deepEqual(
    affectedBy("scripts/tests/fixtures/relayer-wire/info.json"),
    { checks: ["web", "relayer"], sites: [] },
  );
});

test("the landing site selects imported wallet files and shared inputs", () => {
  for (const file of [
    "apps/web/src/components/TokenSelect.tsx",
    "apps/web/src/assets.ts",
    "apps/web/src/issuer-freeze.ts",
    "apps/web/src/components/flow-renderer.ts",
    "apps/web/public/seal-social.png",
    "apps/web/tsconfig.json",
    "config/action-gas.json",
    "seal-pool/packages/contracts/deployments/ethereum-assets.json",
  ])
    assert.deepEqual(affectedBy(file).sites, ["web", "landing"], file);
  assert.deepEqual(affectedBy("apps/shared/analytics.ts").sites, sites);
});

test("independent products and tests select only their deployed sites", () => {
  assert.deepEqual(affectedBy(".github/workflows/probe.yml"), {
    checks: ["ops"],
    sites: [],
  });
  for (const site of ["web", "landing"])
    assert.deepEqual(
      affectedBy(`apps/${site}/public/.well-known/security.txt`),
      { checks: [site, "ops"], sites: [site] },
    );
  assert.deepEqual(affectedBy("apps/web/workers/stark-prover.ts").sites, [
    "web",
  ]);
  assert.deepEqual(affectedBy("apps/web/src/stark-prover.ts").sites, ["web"]);
  assert.deepEqual(affectedBy("apps/landing/index.html"), {
    checks: ["landing", "docs"],
    sites: ["landing"],
  });
  assert.deepEqual(affectedBy("docs/guides/RECOVERY.md").sites, ["docs"]);
  assert.deepEqual(
    affectedBy("scripts/tests/checks/check-production-toolchain.ts"),
    { checks, sites: [] },
  );
  assert.deepEqual(affectedBy("docs/hash-based/SPEC.md"), {
    checks: ["docs", "contracts", "formal"],
    sites: ["docs"],
  });
  for (const file of [
    "apps/web/src/a.test.ts",
    "apps/landing/e2e/action-card.spec.ts",
    "docs/prerender.test.ts",
    "formal-verification/lean/Seal.lean",
    "intent-service-rs/src/main.rs",
    "scripts/tests/unit/ci-changes.test.ts",
    "seal-cli/Cargo.toml",
  ])
    assert.deepEqual(affectedBy(file).sites, [], file);
  for (const file of [
    "justfile",
    "scripts/just/build.just",
    "config/npm/package-lock.json",
    "config/npm/package.json",
    "apps/landing/package.json",
    "scripts/build/link-workspace.ts",
    "scripts/build/build-proof-workers.ts",
    "new-component/manifest",
  ])
    assert.deepEqual(affectedBy(file), { checks, sites }, file);
});

test("committed ranges and local work are independent, with deletions and both sides of renames", () => {
  const cwd = mkdtempSync(join(tmpdir(), "seal-affected-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  try {
    git("init", "--quiet");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.invalid");
    git("config", "commit.gpgsign", "false");
    git("config", "core.hooksPath", "/dev/null");
    mkdirSync(join(cwd, "docs"));
    writeFileSync(join(cwd, "docs/delete.md"), "delete");
    writeFileSync(join(cwd, "old"), "move");
    git("add", ".");
    git("commit", "--quiet", "-m", "base");
    const base = git("rev-parse", "HEAD");
    rmSync(join(cwd, "docs/delete.md"));
    renameSync(join(cwd, "old"), join(cwd, "docs/new\nname"));
    git("add", "-A");
    git("commit", "--quiet", "-m", "move");
    const head = git("rev-parse", "HEAD");
    writeFileSync(join(cwd, "staged"), "1");
    git("add", "staged");
    writeFileSync(join(cwd, "untracked"), "2");
    const committed = ["docs/delete.md", "docs/new\nname", "old"];
    assert.deepEqual(changedFiles(base, head, cwd), committed);
    assert.deepEqual(changedFiles(head, undefined, join(cwd, "docs")), [
      "staged",
      "untracked",
    ]);
    assert.deepEqual(changedFiles(base, undefined, cwd), [
      ...committed,
      "staged",
      "untracked",
    ]);
    assert.throws(() => changedFiles("--bad-option", head, cwd));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("a failed site build blocks every promotion and a successful batch deploys each project's own output", (t) => {
  const fixture = mkdtempSync(join(tmpdir(), "seal-site-builds-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const repo = join(fixture, "repo");
  const bin = join(fixture, "bin");
  mkdirSync(repo);
  mkdirSync(bin);
  const writeTool = (name: string, body: string) =>
    writeFileSync(join(bin, name), "#!/bin/sh\nset -eu\n" + body, {
      mode: 0o700,
    });
  const calls = join(fixture, "calls");
  const env = {
    PATH: bin + ":/usr/bin:/bin",
    HOME: fixture,
    VITE_SEAL_RELAYER: "fixture-override",
    VITE_DEPOSIT_SCREENING: "true",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    // macOS: the git shim needs the developer directory a machine without Xcode's license uses.
    ...(process.env.DEVELOPER_DIR
      ? { DEVELOPER_DIR: process.env.DEVELOPER_DIR }
      : {}),
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, env, encoding: "utf8" }).trim();
  git("init", "--quiet");
  for (const root of ["apps/web", "apps/landing", "docs"]) {
    mkdirSync(join(repo, root), { recursive: true });
    writeFileSync(join(repo, root, "vercel.json"), "{}");
  }
  mkdirSync(join(repo, "scripts/ci"), { recursive: true });
  const scripts = resolve(import.meta.dirname, "../..");
  writeFileSync(
    join(repo, "scripts/ci/affected.ts"),
    readFileSync(join(scripts, "ci/affected.ts")),
  );
  mkdirSync(join(repo, "config/npm"), { recursive: true });
  mkdirSync(join(repo, "scripts/git-hooks"), { recursive: true });
  writeFileSync(
    join(repo, "scripts/git-hooks/pre-push"),
    readFileSync(join(scripts, "git-hooks/pre-push")),
  );
  writeFileSync(join(repo, "config/npm/package-lock.json"), "{}");
  git("add", ".");
  git("commit", "--quiet", "-m", "base");
  const base = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", base);
  const installed = join(repo, ".git/seal-hooks/pre-push");
  mkdirSync(join(repo, ".git/seal-hooks"));
  writeFileSync(
    installed,
    readFileSync(join(repo, "scripts/git-hooks/pre-push")),
    { mode: 0o700 },
  );
  git("switch", "-qc", "candidate");
  writeFileSync(join(repo, "config/npm/package.json"), "{}");
  git("add", ".");
  git("commit", "--quiet", "-m", "touch every site");
  const candidate = git("rev-parse", "HEAD");
  writeTool(
    "node",
    `if [ "$1" = -p ]; then echo 24; else exec "${process.execPath}" "$@"; fi`,
  );
  writeTool(
    "npm",
    `test "$1" = --prefix
test "$2" = config/npm
test "$3" = ci
test -z "$(printenv VITE_SEAL_RELAYER)"
test -z "$(printenv VITE_DEPOSIT_SCREENING)"
test ! -e "$2/node_modules"
mkdir "$2/node_modules"`,
  );
  writeTool(
    "vercel",
    `
CALLS="$HOME/calls"
printf '%s %s\\n' "$1" "$VERCEL_PROJECT_ID" >> "$CALLS"
case "$1" in
  pull)
    mkdir -p .vercel
    echo SEAL_TESTNET_RPC_URL=fixture > .vercel/.env.production.local
    echo 'IGNORED=$(touch "$HOME/sourced-env")' >> .vercel/.env.production.local
    if [ -f "$HOME/opt-in" ]; then
      echo 'VITE_DEPOSIT_SCREENING="true"' >> .vercel/.env.production.local
    elif [ -f "$HOME/opt-out" ]; then
      echo 'VITE_DEPOSIT_SCREENING=false' >> .vercel/.env.production.local
    fi
    echo "$VERCEL_PROJECT_ID" > .vercel/project.json ;;
  build)
    test "$VERCEL_INSTALL_COMPLETED" = 1
    test "$VERCEL_ENV" = production
    test -z "$(printenv VITE_SEAL_RELAYER)"
    test ! -e .vercel/.env.production.local
    test -z "$(printenv SEAL_TESTNET_RPC_URL)"
    test ! -e "$HOME/sourced-env"
    if [ -f "$HOME/opt-in" ] && [ "$VERCEL_PROJECT_ID" = "$(head -1 "$CALLS" | cut -d' ' -f2)" ]; then
      test "$(printenv VITE_DEPOSIT_SCREENING)" = true
    else
      test -z "$(printenv VITE_DEPOSIT_SCREENING)"
    fi
    if [ -f "$HOME/fail-second" ] && [ "$(grep -c '^build ' "$CALLS")" = 2 ]; then exit 1; fi
    mkdir -p .vercel/output
    echo "$VERCEL_PROJECT_ID" > .vercel/output/config.json ;;
  deploy)
    test "$(cat .vercel/project.json)" = "$VERCEL_PROJECT_ID"
    test "$(cat .vercel/output/config.json)" = "$VERCEL_PROJECT_ID" ;;
  *) exit 1 ;;
esac`,
  );
  const invoke = (target: string, fail = false, dry = false, from = base) => {
    writeFileSync(calls, "");
    if (fail) writeFileSync(join(fixture, "fail-second"), "");
    else rmSync(join(fixture, "fail-second"), { force: true });
    execFileSync(installed, [], {
      cwd: repo,
      env: {
        ...env,
        SEAL_DEPLOY_DRY: dry ? "1" : "0",
      },
      input: `refs/heads/main ${target} refs/heads/main ${from}\n`,
      stdio: ["pipe", "pipe", "pipe"],
    });
  };
  const actions = () =>
    readFileSync(calls, "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split(" ")[0]);
  const requiresMain =
    /a site build requires a commit on the first-parent history/;
  // A candidate cannot start installation or a dry build on the release machine.
  for (const dry of [true, false]) {
    assert.throws(() => invoke(candidate, false, dry), requiresMain);
    assert.equal(readFileSync(calls, "utf8"), "");
    assert.equal(existsSync(join(repo, ".git/seal-deploy/tree")), false);
  }
  // Preserve a merge's second parent as a distinct snapshot from the reviewed merge result.
  git("switch", "-qc", "release", base);
  git("merge", "--no-ff", "--quiet", "candidate", "-m", "approve site changes");
  const target = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", target);
  assert.throws(() => invoke(candidate), requiresMain);
  assert.equal(existsSync(join(repo, ".git/seal-deploy/tree")), false);
  git("switch", "-qc", "backend-only", target);
  mkdirSync(join(repo, "intent-service-rs"));
  writeFileSync(
    join(repo, "intent-service-rs/backend.rs"),
    "// backend-only change\n",
  );
  git("add", ".");
  git("commit", "-qm", "change only the relayer");
  const backend = git("rev-parse", "HEAD");
  invoke(backend, false, false, target);
  assert.equal(readFileSync(calls, "utf8"), "");
  assert.equal(existsSync(join(repo, ".git/seal-deploy/tree")), false);
  // Neither the checkout nor an unmerged planner is a source of release instructions.
  git("switch", "-q", "candidate");
  writeFileSync(
    join(repo, "scripts/ci/affected.ts"),
    "// candidate planner fixture\n",
  );
  writeFileSync(
    join(repo, "scripts/git-hooks/pre-push"),
    "# unused checkout hook\n",
  );
  git("commit", "-qam", "change release tooling in the candidate");
  assert.throws(() => invoke(git("rev-parse", "HEAD")), requiresMain);
  assert.equal(readFileSync(calls, "utf8"), "");
  assert.throws(() => invoke(target, true));
  assert.deepEqual(actions(), ["pull", "build", "pull", "build"]);
  const builds = ["pull", "build", "pull", "build", "pull", "build"];
  writeFileSync(join(fixture, "opt-out"), "");
  assert.throws(() => invoke(target, false, true));
  assert.deepEqual(actions(), builds);
  rmSync(join(fixture, "opt-out"));
  writeFileSync(join(fixture, "opt-in"), "");
  invoke(target);
  assert.deepEqual(actions(), [...builds, "deploy", "deploy", "deploy"]);
  invoke(target);
  assert.equal(readFileSync(calls, "utf8"), "");
  invoke(base);
  assert.deepEqual(actions(), [...builds, "deploy", "deploy", "deploy"]);
});
