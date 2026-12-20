// Forge 1.5.1 rejects the names of newer lints, even in inline directives.
// Check those line and statement exceptions with the newer linter. A change
// in rule, file, source text or multiplicity must be reviewed explicitly.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cp,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const project = resolve("seal-pool/packages/contracts");
const reviewed = JSON.parse(
  await readFile("config/forge-lint-reviewed.json", "utf8"),
);
const binary = process.argv[2] ?? "forge";
const forge = binary.includes("/") ? resolve(binary) : binary;

function lint(cwd: string) {
  const result = spawnSync(
    forge,
    [
      "lint",
      "--offline",
      "--json",
      "--deny",
      "never",
      "--report-unused-suppressions",
    ],
    {
      cwd,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stderr, "");
  return result.stdout.trim().split("\n").filter(Boolean);
}

const work = await mkdtemp(join(tmpdir(), "seal-lint-"));
try {
  // Forge lint can overwrite build artifacts. Keep both passes in the copy.
  for (const name of ["foundry.toml", "remappings.txt", "lib", "src", "test"]) {
    await cp(join(project, name), join(work, name), {
      recursive: true,
      dereference: true,
    });
  }
  assert.deepEqual(
    lint(work),
    [],
    "Unexpected diagnostics or unused Forge lint directives",
  );
  const src = join(work, "src");
  for (const file of await readdir(src, { recursive: true })) {
    if (!file.endsWith(".sol")) continue;
    const path = join(src, file);
    const original = await readFile(path, "utf8");
    const raw = original.replace(
      /^[ \t]*\/\/ forge-lint: disable-next-(?:line|item)[ \t]*$/gm,
      "",
    );
    if (raw !== original) await writeFile(path, raw);
  }

  const diagnostics = lint(work);
  const byRule = new Map<string, string[]>();
  for (const row of diagnostics) {
    const { code, spans, level } = JSON.parse(row);
    const span = spans.find((s: { is_primary: boolean }) => s.is_primary);
    assert.ok(
      level === "warning" && code?.code && span?.file_name.startsWith("src/"),
      row,
    );
    const text = span.text
      .map((line: { text: string }) => line.text.trim())
      .join(" ");
    const entries = byRule.get(code.code) ?? [];
    entries.push(`${span.file_name} ${text}`);
    byRule.set(code.code, entries);
  }
  const observed = Object.fromEntries(
    [...byRule].map(([rule, entries]) => {
      const digest = createHash("sha256")
        .update(entries.sort().join("\n"))
        .digest("hex");
      if (reviewed[rule]?.sha256 !== digest) {
        console.error(`Review ${rule}\n${entries.join("\n")}`);
      }
      return [rule, { count: entries.length, sha256: digest }];
    }),
  );
  assert.deepEqual(observed, reviewed, "Forge lint exceptions changed");
  console.log(
    `Forge lint passed. Verified ${diagnostics.length} reviewed diagnostics across ${byRule.size} rules.`,
  );
} finally {
  await rm(work, { recursive: true, force: true });
}
