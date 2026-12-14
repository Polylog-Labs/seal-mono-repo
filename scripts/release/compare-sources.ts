/** Inventory two committed trees for manual review. Never execute either tree. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

const contracts = "seal-pool/packages/contracts/";
const seal = contracts + "src/contracts/seal/";

// Hints for assigning review. Every path, including unrecognized paths, is compared.
const areas = [
  ["verifiers", seal + "verifiers/"],
  ["pool", seal + "pool/"],
  ["settlement", seal + "settlement/"],
  ["deposit addresses", seal + "deposit-addresses/"],
  ["adapters", seal + "adapters/"],
  ["routing", seal + "routing/"],
  ["other contract inputs", contracts],
  ["direct proof", "crates/seal-air/", "crates/seal-core/"],
  ["recursive proof", "crates/seal-agg/"],
  ["vendored dependencies", "vendor/"],
  ["browser prover", "releases/prover/", "crates/seal-wasm/"],
  ["other prover inputs", "crates/"],
  ["client", "seal-pool/packages/sdk/", "clients/", "apps/", "seal-cli/"],
  ["relayer", "intent-service-rs/"],
  ["configuration", "config/"],
  ["scripts", "scripts/"],
  ["formal verification", "formal-verification/"],
] as const;

function area(path: string) {
  if (path === contracts + "test/fixtures/seal/batch/root16.key")
    return "root key";
  for (const [name, ...prefixes] of areas) {
    if (prefixes.some((prefix) => path.startsWith(prefix))) return name;
  }
  return "other";
}

type Entry = { mode: string; oid: string };

function inventory(cwd: string, commit: string) {
  assert.match(commit, /^[0-9a-f]{40}$/, "Supply a full lowercase commit SHA");
  function git(...args: string[]) {
    return execFileSync("git", ["--no-replace-objects", ...args], {
      cwd,
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
      maxBuffer: 32 * 1024 * 1024,
    });
  }
  assert.equal(git("cat-file", "-t", commit).toString().trim(), "commit");
  const tree = git("rev-parse", commit + "^{tree}")
    .toString()
    .trim();
  const files = new Map<string, Entry>();
  // Include symlinks, executable bits and gitlinks. Never dereference a path.
  const bytes = git("ls-tree", "--full-tree", "-rz", tree);
  const records = new TextDecoder("utf-8", { fatal: true })
    .decode(bytes)
    .split("\0");
  assert.equal(records.pop(), "");
  for (const line of records) {
    const tab = line.indexOf("\t");
    const header = line
      .slice(0, tab)
      .match(/^([0-7]{6}) (?:blob|commit) ([0-9a-f]{40})$/);
    assert.ok(header && tab > 0, "Unexpected Git tree entry");
    const path = line.slice(tab + 1);
    assert.ok(path && !files.has(path), "Empty or repeated Git path");
    files.set(path, { mode: header[1], oid: header[2] });
  }
  return { commit, tree, files };
}

export function compareSources(
  cwd: string,
  reviewed: string,
  candidate: string,
) {
  const before = inventory(cwd, reviewed);
  const after = inventory(cwd, candidate);
  const paths = new Set([...before.files.keys(), ...after.files.keys()]);
  const changes = [];
  for (const path of [...paths].sort()) {
    const from = before.files.get(path) ?? null;
    const to = after.files.get(path) ?? null;
    if (from?.oid !== to?.oid || from?.mode !== to?.mode)
      changes.push({ area: area(path), path, from, to });
  }
  return {
    reviewed: { commit: reviewed, tree: before.tree, files: before.files.size },
    candidate: { commit: candidate, tree: after.tree, files: after.files.size },
    changes,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const args = process.argv.slice(2);
  assert.equal(args.length, 2, "Expected reviewed and candidate commit SHAs");
  console.log(
    JSON.stringify(compareSources(process.cwd(), args[0], args[1]), null, 2),
  );
}
