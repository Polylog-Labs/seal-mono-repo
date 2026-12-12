/**
 * The hash-based browser prover (crates/seal-wasm) as the web app serves it: the single-threaded
 * and WASM-threads builds pinned under releases/prover/seal-wasm, with a manifest of their bytes
 * and of the sources they were built from. Vercel can't build the threaded build (nightly,
 * build-std), so the app ships these committed files.
 *
 *   --write   rebuild both builds (scripts/hash-based/wasm.sh) and pin them (`just build-stark-prover`)
 *   --compare rebuild and compare the served files without changing the release
 *   --check   check the pinned files against the manifest, and the manifest against the sources
 *
 * `installStarkProver` copies the pinned files into the app's public/prover/ (the web build's
 * pre-step, scripts/build/build-proof-workers.ts).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
export const starkProverRelease = join(root, "releases/prover/seal-wasm");
const built = join(root, ".local/hash-based/wasm");
const FORMAT = "seal-stark-prover";
/** Each build directory of wasm.sh, and the files of it the browser loads. */
const BUILDS = ["pkg", "pkg-threads"] as const;
const SERVED =
  /^(seal_wasm\.js|seal_wasm_bg\.wasm|snippets\/wasm-bindgen-rayon-[0-9a-f]+\/src\/workerHelpers\.js)$/;
/**
 * What the WASM is compiled from: the crates it links (seal-agg for batch slots), the patches of
 * the vendored Plonky3 crates it links, the toolchain and the build script.
 */
const SOURCE_CRATES = [
  "seal-air",
  "seal-core",
  "seal-client",
  "seal-agg",
  "seal-wasm",
];
const SOURCE_FILES = [
  "crates/Cargo.toml",
  "crates/Cargo.lock",
  "crates/rust-toolchain.toml",
  "crates/seal-wasm/js/types.d.ts",
  "scripts/hash-based/wasm.sh",
  "vendor/p3-fri-0.9.0-rc.2.diff",
  "vendor/p3-merkle-tree-0.9.0-rc.2.diff",
  "vendor/p3-recursion-3a69ba6.diff",
];

export interface StarkProverFile {
  bytes: number;
  sha256: string;
}
export interface StarkProverManifest {
  format: typeof FORMAT;
  version: 1;
  toolchain: string;
  wasmBindgen: string;
  wasmPack: string;
  compilerHost: string;
  /** Served path under /prover/ -> size and SHA-256. */
  files: Record<string, StarkProverFile>;
  /** Repository path -> SHA-256 of every source file. */
  sources: Record<string, string>;
}

const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

async function files(directory: string): Promise<string[]> {
  return (await readdir(directory, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) =>
      relative(directory, join(entry.parentPath, entry.name)).replaceAll(
        "\\",
        "/",
      ),
    )
    .sort();
}

export async function starkProverSources(): Promise<Record<string, string>> {
  const paths = [...SOURCE_FILES];
  for (const crate of SOURCE_CRATES) {
    paths.push(`crates/${crate}/Cargo.toml`);
    for (const file of await files(join(root, "crates", crate, "src")))
      paths.push(`crates/${crate}/src/${file}`);
  }
  paths.sort();
  return Object.fromEntries(
    await Promise.all(
      paths.map(async (p) => [p, sha(await readFile(join(root, p)))]),
    ),
  );
}

/**
 * The pinned manifest, with every pinned file checked against it. With `sources`, the manifest
 * must also name the current sources: a stale pin fails.
 */
export async function checkedStarkProver({ sources = true } = {}) {
  const manifest: StarkProverManifest = JSON.parse(
    await readFile(join(starkProverRelease, "manifest.json"), "utf8"),
  );
  assert.equal(manifest.format, FORMAT);
  assert.equal(manifest.version, 1);
  assert.deepEqual(
    Object.keys(manifest.files).sort(),
    (await files(starkProverRelease)).filter((p) => p !== "manifest.json"),
    "releases/prover/seal-wasm holds exactly the files of its manifest",
  );
  for (const build of BUILDS)
    for (const name of ["seal_wasm.js", "seal_wasm_bg.wasm"])
      assert.ok(manifest.files[`${build}/${name}`], `missing ${build}/${name}`);
  for (const [path, pinned] of Object.entries(manifest.files)) {
    const bytes = await readFile(join(starkProverRelease, path));
    assert.equal(bytes.length, pinned.bytes, `${path} size`);
    assert.equal(sha(bytes), pinned.sha256, `${path} differs from its pin`);
  }
  if (sources)
    assert.deepEqual(
      manifest.sources,
      await starkProverSources(),
      "The pinned STARK prover is stale: run just build-stark-prover",
    );
  return manifest;
}

/** Copies the pinned prover and its manifest into `directory` (the app's public/prover/). */
export async function installStarkProver(
  directory: string,
  { sources = true } = {},
) {
  const manifest = await checkedStarkProver({ sources });
  await rm(directory, { recursive: true, force: true });
  await mkdir(directory, { recursive: true });
  await cp(starkProverRelease, directory, { recursive: true });
  return manifest;
}

function version(command: string, args: string[]) {
  return execFileSync(command, args, { cwd: join(root, "crates") })
    .toString()
    .trim();
}

async function build(compare: boolean) {
  const expected = compare ? await checkedStarkProver() : null;
  if (expected) {
    assert.equal(version("rustc", ["--version"]), expected.toolchain);
    assert.equal(version("wasm-pack", ["--version"]), expected.wasmPack);
  }
  const home = homedir();
  const remap = [
    [root.replace(/\/$/, ""), "/seal"],
    [resolve(process.env.CARGO_HOME || join(home, ".cargo")), "/cargo"],
    [resolve(process.env.RUSTUP_HOME || join(home, ".rustup")), "/rustup"],
  ].map(([from, to]) => `--remap-path-prefix=${from}=${to}`);
  execFileSync(join(root, "scripts/hash-based/wasm.sh"), {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, SEAL_WASM_RUSTFLAGS: remap.join(" ") },
  });
  const pinned: Record<string, StarkProverFile> = {};
  if (!compare) await rm(starkProverRelease, { recursive: true, force: true });
  for (const build of BUILDS)
    for (const file of await files(join(built, build))) {
      if (!SERVED.test(file)) continue;
      const bytes = await readFile(join(built, build, file));
      const text = bytes.toString("latin1");
      assert.ok(
        !text.includes(home),
        `${build}/${file} embeds the builder's home directory`,
      );
      const path = `${build}/${file}`;
      pinned[path] = { bytes: bytes.length, sha256: sha(bytes) };
      if (compare) continue;
      await mkdir(dirname(join(starkProverRelease, path)), { recursive: true });
      await writeFile(join(starkProverRelease, path), bytes);
    }
  if (expected) {
    assert.deepEqual(
      pinned,
      expected.files,
      "Rebuilt browser prover differs from release",
    );
    await checkedStarkProver();
    console.log("Rebuilt browser prover matches all pinned files");
    return;
  }
  const rustc = version("rustc", ["-vV"]);
  const manifest: StarkProverManifest = {
    format: FORMAT,
    version: 1,
    toolchain: rustc.split("\n")[0],
    wasmBindgen: (
      await readFile(join(root, "crates/Cargo.lock"), "utf8")
    ).match(/name = "wasm-bindgen"\nversion = "([^"]+)"/)![1],
    wasmPack: version("wasm-pack", ["--version"]),
    compilerHost: rustc.match(/^host: (.+)$/m)![1],
    files: Object.fromEntries(Object.entries(pinned).sort()),
    sources: await starkProverSources(),
  };
  await writeFile(
    join(starkProverRelease, "manifest.json"),
    JSON.stringify(manifest, null, 2) + "\n",
  );
  await checkedStarkProver();
  for (const [path, file] of Object.entries(manifest.files))
    console.log(`Pinned ${path} (${file.bytes} bytes, ${file.sha256})`);
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const [mode, ...extra] = process.argv.slice(2);
  assert.ok(
    ["--write", "--check", "--compare"].includes(mode) && !extra.length,
    "Use --write, --compare or --check for the STARK prover",
  );
  if (mode !== "--check") await build(mode === "--compare");
  else {
    const manifest = await checkedStarkProver();
    console.log(
      `STARK prover pin matches its ${Object.keys(manifest.files).length} files and sources`,
    );
  }
}
