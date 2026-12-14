import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { compareSources } from "../../release/compare-sources.ts";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "seal-review-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  function git(...args: string[]) {
    return execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env: {
        HOME: dir,
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.org",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.org",
      },
    }).trim();
  }
  git("init", "-q", "--object-format=sha1");
  const blob = (contents: string) => {
    writeFileSync(join(dir, "data"), contents);
    return git("hash-object", "-w", "data");
  };
  function put(path: string, contents: string, mode = "100644") {
    git("update-index", "--add", "--cacheinfo", mode, blob(contents), path);
  }
  const commit = () => git("commit-tree", git("write-tree"), "-m", "Fixture");
  return { dir, git, blob, put, commit };
}

test("compares complete independent trees including modes, removals and paths outside known areas", (t) => {
  const { dir, git, blob, put, commit } = fixture(t);
  const pool =
    "seal-pool/packages/contracts/src/contracts/seal/pool/SealPool.sol";
  const unusual = "new\tname\nπ";
  put(pool, "old");
  put("old path", "moved");
  put("scripts/tool", "run");
  put("unchanged", "same");
  const reviewed = commit();
  git("update-index", "--force-remove", "old path");
  put(unusual, "moved");
  put(pool, "new");
  put("scripts/tool", "run", "100755");
  put("link", "../missing", "120000");
  const candidate = commit();
  // Working files, replace refs, and the caller's index are outside both inputs.
  git("replace", reviewed, candidate);
  put("unrelated", "uncommitted");
  const report = compareSources(dir, reviewed, candidate);
  assert.equal(report.reviewed.files, 4);
  assert.equal(report.candidate.files, 5);
  assert.notEqual(report.reviewed.tree, report.candidate.tree);
  const entry = (s: string, mode = "100644") => ({ mode, oid: blob(s) });
  assert.deepEqual(report.changes, [
    {
      area: "other",
      path: "link",
      from: null,
      to: entry("../missing", "120000"),
    },
    { area: "other", path: unusual, from: null, to: entry("moved") },
    { area: "other", path: "old path", from: entry("moved"), to: null },
    {
      area: "scripts",
      path: "scripts/tool",
      from: entry("run"),
      to: entry("run", "100755"),
    },
    { area: "pool", path: pool, from: entry("old"), to: entry("new") },
  ]);
});

test("the same tree is a valid empty comparison", (t) => {
  const { dir, put, commit } = fixture(t);
  put("file", "unchanged");
  const ref = commit();
  const report = compareSources(dir, ref, ref);
  assert.equal(report.reviewed.commit, ref);
  assert.deepEqual(report.reviewed, report.candidate);
  assert.deepEqual(report.changes, []);
});

test("rejects ambiguous revisions and full IDs for non-commits", (t) => {
  const { dir, blob, commit } = fixture(t);
  const ref = commit();
  for (const invalid of [
    "HEAD",
    ref.slice(0, 7),
    "--all",
    ref + "^",
    ref + "\n",
  ]) {
    assert.throws(
      () => compareSources(dir, invalid, ref),
      /full lowercase commit/,
    );
  }
  assert.throws(() => compareSources(dir, ref, blob("text")), /blob/);
});
