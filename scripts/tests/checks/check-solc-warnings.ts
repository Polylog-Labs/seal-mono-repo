// Inspect solc's unfiltered diagnostics, independently of Foundry's display filters.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";

const project = "seal-pool/packages/contracts";
// `count` (default 1): how often solc reports it in one build. A file with several flagged names,
// or built under several compiler profiles (foundry.toml), reports it more than once.
const exceptions: {
  path: string;
  code: string;
  message: string;
  count?: number;
}[] = JSON.parse(await readFile("config/solc-warning-exceptions.json", "utf8"));
let output: string;
if (process.argv[2]) output = await readFile(process.argv[2], "utf8");
else {
  const build = spawnSync("forge", ["build", "--force", "--json"], {
    cwd: project,
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
  });
  assert.ifError(build.error);
  assert.equal(build.status, 0, build.stderr || build.stdout);
  output = build.stdout;
}
const compiled = JSON.parse(output);
assert.ok(
  Object.keys(compiled.sources ?? {}).length > 0,
  "Expected a fresh, complete compilation",
);
const seen = new Map<string, number>();
let testSizeWarnings = 0;
for (const diagnostic of compiled.errors ?? []) {
  if (diagnostic.severity === "info") continue;
  assert.equal(diagnostic.severity, "warning", diagnostic.formattedMessage);
  const { file } = diagnostic.sourceLocation ?? {};
  const code = String(diagnostic.errorCode);
  if (["5574", "3860"].includes(code) && /^(test|script)\//.test(file)) {
    // Test/deployment harnesses embed child bytecode. Production and extension
    // contracts are deliberately excluded and have executable EIP-170 size tests.
    ++testSizeWarnings;
    continue;
  }
  const id = `${file}:${code}`;
  const reviewed = exceptions.find(
    (entry) =>
      entry.path === file &&
      entry.code === code &&
      entry.message === diagnostic.message,
  );
  assert.ok(
    reviewed,
    `Unreviewed solc warning:\n${diagnostic.formattedMessage}`,
  );
  assert.equal(diagnostic.message, reviewed.message);
  seen.set(id, (seen.get(id) ?? 0) + 1);
}
assert.deepEqual(
  [...seen].sort(),
  exceptions
    .map((entry): [string, number] => [
      `${entry.path}:${entry.code}`,
      entry.count ?? 1,
    ])
    .sort(),
  "Compiler exception set changed; inspect the unfiltered diagnostics",
);
console.log(
  `No unreviewed solc warnings. ${seen.size} documented warning exceptions; ${testSizeWarnings} test/script size notices.`,
);
