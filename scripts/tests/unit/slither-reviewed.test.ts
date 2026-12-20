import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("saved reports require one matching, explained review per key", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "seal-report-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "config"));
  const script = fileURLToPath(
    new URL("../checks/check-slither.ts", import.meta.url),
  );
  const finding = {
    check: "sample",
    impact: "Medium",
    description: "Example.run() (Example.sol#10-15)",
  };
  const review = {
    check: "sample",
    reason: "Example for a saved report",
    // The saved key omits the line range in the report.
    findings: { a237c6b59cfda761: "Example.run()" },
  };
  function check(
    reviews: (typeof review)[],
    error?: RegExp,
    impact = finding.impact,
  ) {
    writeFileSync(
      join(cwd, "config/slither-reviewed.json"),
      JSON.stringify(reviews),
    );
    writeFileSync(
      join(cwd, "report.json"),
      JSON.stringify({
        success: true,
        results: { detectors: [{ ...finding, impact }] },
      }),
    );
    const run = spawnSync(
      process.execPath,
      ["--experimental-strip-types", script, "report.json"],
      {
        cwd,
        encoding: "utf8",
      },
    );
    assert.ifError(run.error);
    if (error) {
      assert.equal(run.status, 1);
      assert.match(run.stderr, error);
    } else assert.equal(run.status, 0, run.stderr);
  }
  check([review]);
  check([{ ...review, reason: " " }], /Missing review reason/);
  check([review, review], /Duplicate review key/);
  check([{ ...review, check: "other" }], /belongs under sample/);
  check([], /Unreviewed Slither/, "High");
  check([review], /no longer reports/, "Low");
  check([], undefined, "Low");
});
