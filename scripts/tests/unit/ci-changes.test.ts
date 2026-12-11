import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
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
  writeFileSync(join(repo, "config/npm/package.json"), "{}");
  git("add", ".");
  git("commit", "--quiet", "-m", "touch every site");
  const target = git("rev-parse", "HEAD");
  writeTool(
    "node",
    `if [ "$1" = -p ]; then echo 24; else exec "${process.execPath}" "$@"; fi`,
  );
  writeTool(
    "npm",
    'test "$1" = --prefix && test "$2" = config/npm && mkdir -p "$2/node_modules"',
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
    echo "$VERCEL_PROJECT_ID" > .vercel/project.json ;;
  build)
    test "$VERCEL_INSTALL_COMPLETED" = 1
    test "$VERCEL_ENV" = production
    if [ -f "$HOME/fail-second" ] && [ "$(grep -c '^build ' "$CALLS")" = 2 ]; then exit 1; fi
    mkdir -p .vercel/output
    echo "$VERCEL_PROJECT_ID" > .vercel/output/config.json ;;
  deploy)
    test "$(cat .vercel/project.json)" = "$VERCEL_PROJECT_ID"
    test "$(cat .vercel/output/config.json)" = "$VERCEL_PROJECT_ID" ;;
  *) exit 1 ;;
esac`,
  );
  const invoke = (fail: boolean, dry = false) => {
    writeFileSync(calls, "");
    if (fail) writeFileSync(join(fixture, "fail-second"), "");
    else rmSync(join(fixture, "fail-second"), { force: true });
    execFileSync("sh", [join(scripts, "git-hooks/pre-push")], {
      cwd: repo,
      env: {
        ...env,
        SEAL_DEPLOY_DRY: dry ? "1" : "0",
      },
      input: `refs/heads/main ${target} refs/heads/main ${base}\n`,
      stdio: ["pipe", "pipe", "pipe"],
    });
  };
  const actions = () =>
    readFileSync(calls, "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split(" ")[0]);
  assert.throws(() => invoke(true));
  assert.deepEqual(actions(), ["pull", "build", "pull", "build"]);
  const builds = ["pull", "build", "pull", "build", "pull", "build"];
  assert.throws(() => invoke(false, true));
  assert.deepEqual(actions(), builds);
  invoke(false);
  assert.deepEqual(actions(), [...builds, "deploy", "deploy", "deploy"]);
  invoke(false);
  assert.equal(readFileSync(calls, "utf8"), "");
});
