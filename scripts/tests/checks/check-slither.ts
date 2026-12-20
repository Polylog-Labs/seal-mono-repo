// Run Slither on the contracts and fail on high or medium findings that nobody has reviewed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { resolve } from "node:path";

const slither = "slither-analyzer==0.11.6";
const project = "seal-pool/packages/contracts";
const reviewedFile = "config/slither-reviewed.json";

type Finding = { check: string; impact: string; description: string };
// `findings` maps each finding's key to the function it is in.
const reviewed: {
  check: string;
  reason: string;
  findings: Record<string, string>;
}[] = JSON.parse(await readFile(reviewedFile, "utf8"));

const known = new Map<string, string>();
for (const { check, reason, findings } of reviewed) {
  assert.ok(
    reason?.trim(),
    `Missing review reason for ${check} in ${reviewedFile}`,
  );
  for (const id of Object.keys(findings)) {
    assert.ok(!known.has(id), `Duplicate review key ${id} in ${reviewedFile}`);
    known.set(id, check);
  }
}

// Slither's own IDs include line numbers and the order of the trace, which changes between runs.
// This key drops those and the numbers of Slither's temporary variables.
function key({ check, description }: Finding): string {
  const lines = description
    .split("\n")
    .map((line) =>
      line
        .replace(/#\d+(-\d+)?/g, "")
        .replace(/\b(REF|TMP|TUPLE)_\d+/g, "$1")
        .trim(),
    )
    .filter(Boolean)
    .sort();
  return createHash("sha256")
    .update([check, ...lines].join("\n"))
    .digest("hex")
    .slice(0, 16);
}

// Pass a saved JSON report to check it without running Slither.
let report = process.argv[2];
if (!report) {
  report = resolve(".local/slither/report.json");
  await rm(report, { force: true }); // Slither does not overwrite a report.
  await mkdir(".local/slither", { recursive: true });
  const run = spawnSync(
    "uvx",
    ["--from", slither, "slither", ".", "--fail-none", "--json", report],
    {
      cwd: project,
      encoding: "utf8",
      // Slither builds without the tests. In the shared output folder that breaks the next
      // `forge test`, which then finds two artifacts for one contract.
      env: {
        ...process.env,
        FOUNDRY_OUT: resolve(".local/slither/out"),
        FOUNDRY_CACHE_PATH: resolve(".local/slither/cache"),
      },
      maxBuffer: 512 * 1024 * 1024,
    },
  );
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr || run.stdout);
}
const { success, error, results } = JSON.parse(await readFile(report, "utf8"));
assert.ok(success, `Slither failed: ${error}`);
const findings: Finding[] = results.detectors ?? [];
assert.ok(findings.length > 0, "Expected a complete Slither report");

const seen = new Set<string>();
const unreviewed: string[] = [];
let low = 0;
for (const finding of findings) {
  if (!["High", "Medium"].includes(finding.impact)) {
    ++low;
    continue;
  }
  const id = key(finding);
  seen.add(id);
  if (known.has(id)) {
    assert.equal(
      known.get(id),
      finding.check,
      `Review key ${id} belongs under ${finding.check} in ${reviewedFile}`,
    );
  } else {
    unreviewed.push(
      `${id} ${finding.impact} ${finding.check}\n${finding.description}`,
    );
  }
}
assert.equal(
  unreviewed.length,
  0,
  `Unreviewed Slither findings. Fix each one, or add its key and the reason it is safe to ${reviewedFile}:\n\n${unreviewed.join("\n")}`,
);
const stale = [...known.keys()].filter((id) => !seen.has(id));
assert.deepEqual(
  stale,
  [],
  `Slither no longer reports these findings. Remove them from ${reviewedFile}`,
);
console.log(
  `No unreviewed high or medium Slither findings. ${seen.size} reviewed; ${low} low findings in ${report}.`,
);
