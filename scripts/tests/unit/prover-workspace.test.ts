import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { withProverWorkspace } from "../../build/release-stark-prover.ts";

async function output(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "seal-prover-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("the browser build moves only patch paths and pins the actual vendored sources", async (t) => {
  const directory = await output(t);
  const original = await readFile(
    new URL("../../../crates/Cargo.toml", import.meta.url),
    "utf8",
  );
  const inputs = await withProverWorkspace(directory, async (stage) => {
    const cargo = await readFile(join(stage, "crates/Cargo.toml"), "utf8");
    assert.equal(
      cargo.replaceAll('path = "vendor/', 'path = "../vendor/'),
      original,
    );
    const patches = [...cargo.matchAll(/path = "vendor\/([^"]+)"/g)];
    assert.equal(patches.length, 3);
    for (const [, name] of patches) {
      const from = new URL(
        `../../../vendor/${name}/src/lib.rs`,
        import.meta.url,
      );
      const staged = join(stage, "crates/vendor", name, "src/lib.rs");
      assert.deepEqual(await readFile(staged), await readFile(from));
    }
  });
  const sources = Object.keys(inputs).filter((p) =>
    /^vendor\/[^/]+\/src\/lib\.rs$/.test(p),
  );
  assert.equal(sources.length, 3);
  for (const p of sources) {
    const bytes = await readFile(new URL("../../../" + p, import.meta.url));
    assert.equal(inputs[p], createHash("sha256").update(bytes).digest("hex"));
  }
  assert.deepEqual(await readdir(directory), []);
});

test("a browser build must preserve the committed dependency lock", async (t) => {
  const directory = await output(t);
  await assert.rejects(
    withProverWorkspace(directory, async (stage) => {
      await writeFile(
        join(stage, "crates/Cargo.lock"),
        "changed in staged build",
      );
    }),
    /changed the dependency lock/,
  );
  assert.deepEqual(await readdir(directory), []);
});

test("a parallel browser build leaves an existing workspace intact", async (t) => {
  const directory = await output(t);
  const existing = join(directory, "prover-workspace");
  await mkdir(existing);
  await writeFile(join(existing, "owner"), "first build");
  await assert.rejects(
    withProverWorkspace(directory, async () =>
      assert.fail("unexpected second build"),
    ),
    { code: "EEXIST" },
  );
  assert.equal(await readFile(join(existing, "owner"), "utf8"), "first build");
});
