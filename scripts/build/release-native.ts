/** Build the Linux release without using the operator's target directories or CPU flags. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
export const nativeTarget = "x86_64-unknown-linux-gnu";
const builds = [
  ["seal-cli", "seal", "x86-64", "seal-cli"],
  ["intent-service-rs", "seal-intent-service", "x86-64", "seal-intent-service"],
  ["crates", "seal-stark", "x86-64-v3", "seal-stark-cli"],
] as const;
export const nativeNames = builds.map(([, name]) => name);
const output = join(root, ".local/release-native");

// The crates manifest is a virtual workspace. Selecting only --bin lets
// Cargo unify seal-core's native features with those of seal-wasm.
export function nativeCargoArgs(
  name: (typeof nativeNames)[number],
  target: string,
) {
  const build = builds.find(([, binary]) => binary === name);
  assert.ok(build, "Unknown native release binary");
  const [workspace, , , pkg] = build;
  return [
    "build",
    "--release",
    "--locked",
    "--target",
    nativeTarget,
    "--manifest-path",
    `${workspace}/Cargo.toml`,
    "--package",
    pkg,
    "--bin",
    name,
    "--target-dir",
    target,
  ];
}

// rustc applies the last matching prefix. Handle a cache inside the checkout
// and both spellings of symlinked directories.
export function pathMappings(checkout: string, cargo: string, rustup: string) {
  const paths = new Map<string, string>();
  for (const [path, prefix] of [
    [checkout, "/seal"],
    [cargo, "/cargo"],
    [rustup, "/rustup"],
  ]) {
    const from = resolve(path);
    assert.ok(
      !from.includes("\x1f") && from !== "/",
      "Invalid release build path",
    );
    paths.set(from, prefix);
    if (existsSync(from)) paths.set(realpathSync(from), prefix);
  }
  return [...paths].sort(([a], [b]) => a.length - b.length);
}

export function nativeInventory(dir: string, mappings: [string, string][]) {
  return nativeNames.map((name) => {
    const bytes = readFileSync(join(dir, name));
    assert.ok(bytes.length, `Empty binary ${name}`);
    for (const [from, to] of mappings)
      if (from !== to)
        assert.ok(
          !bytes.includes(from + "/"),
          `${name} embeds a builder path for ${to}`,
        );
    return {
      name,
      target: nativeTarget,
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  });
}

const cargo = resolve(process.env.CARGO_HOME || join(homedir(), ".cargo"));
const rustup = resolve(process.env.RUSTUP_HOME || join(homedir(), ".rustup"));

function read(path: string) {
  return readFileSync(join(root, path), "utf8").trim();
}
function run(tool: string, ...args: string[]) {
  return execFileSync(tool, args, { cwd: root, encoding: "utf8" }).trim();
}
function source() {
  assert.equal(
    run("git", "status", "--porcelain"),
    "",
    "Use a clean release checkout",
  );
  return run("git", "rev-parse", "HEAD");
}

// Cargo includes paths to dependencies outside a workspace in crate metadata.
// rustc's path remapping happens later. Compile a Git snapshot at the same
// absolute path on every builder, including the patched crates under vendor/.
export function withNativeSources(
  checkout: string,
  commit: string,
  compile: (source: string, target: string) => void,
) {
  assert.match(commit, /^[0-9a-f]{40}$/);
  const dir = join("/tmp", "seal-native-" + commit);
  // Never reuse or remove another build's directory.
  mkdirSync(dir, { mode: 0o700 });
  try {
    const archive = join(dir, "source.tar");
    const source = join(dir, "source");
    mkdirSync(source);
    execFileSync(
      "git",
      ["archive", "--format=tar", "--output=" + archive, commit],
      { cwd: checkout },
    );
    execFileSync("/usr/bin/tar", ["-xf", archive, "-C", source], {
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
    });
    compile(source, join(dir, "target"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function pinnedRust() {
  const rust = read("Makefile").match(
    /^RELAYER_RUST_VERSION\s*:=\s*(\S+)$/m,
  )?.[1];
  assert.ok(rust, "Missing Makefile Rust pin");
  return rust;
}

const nativeCpu = Object.fromEntries(
  builds.map(([, name, target]) => [name, target]),
);
const nativePackages = [
  "gcc-13",
  "binutils",
  "libc6",
  "libc6-dev",
  "libgcc-s1",
  "libssl-dev",
  "libssl3t64",
  "pkg-config",
];

function build() {
  const commit = source();
  const rust = pinnedRust();
  assert.equal(
    process.versions.node,
    read("config/node-version"),
    "Use the pinned Node version",
  );
  const rustc = run("rustup", "which", "--toolchain", rust, "rustc");
  const cargoBin = run("rustup", "which", "--toolchain", rust, "cargo");
  const compiler = run(rustc, "-vV");
  assert.equal(compiler.match(/^release: (.*)$/m)?.[1], rust);
  assert.equal(compiler.match(/^host: (.*)$/m)?.[1], nativeTarget);
  const epoch = run("git", "show", "-s", "--format=%ct", commit);
  const packages = run("dpkg-query", "-W", ...nativePackages).split("\n");
  process.umask(0o022);
  mkdirSync(output, { recursive: true });
  const receipt = join(output, "native.json");
  withNativeSources(root, commit, (checkout, target) => {
    rmSync(receipt, { force: true });
    const paths = pathMappings(checkout, cargo, rustup);
    paths.push([target, "/target"]);
    // Supply native C builds (including vendored libraries) the same path maps.
    const cflags = paths
      .map(
        ([from, to]) =>
          `'-ffile-prefix-map=${from.replaceAll("'", "'\\''")}=${to}'`,
      )
      .join(" ");
    for (const [, name, cpu] of builds) {
      const flags = [
        `-Ctarget-cpu=${cpu}`,
        "-Clinker=/usr/bin/gcc-13",
        "-Clink-arg=-fuse-ld=bfd",
        ...paths.map(([from, to]) => `--remap-path-prefix=${from}=${to}`),
      ];
      execFileSync(cargoBin, nativeCargoArgs(name, target), {
        cwd: checkout,
        stdio: ["ignore", "inherit", "inherit"],
        // Keep ambient operator compiler, linker and profile overrides out of this build.
        env: {
          HOME: homedir(),
          PATH: "/usr/bin:/bin",
          RUSTC: rustc,
          CARGO_HOME: cargo,
          RUSTUP_HOME: rustup,
          CARGO_BUILD_JOBS: process.env.CARGO_BUILD_JOBS || "2",
          SOURCE_DATE_EPOCH: epoch,
          TZ: "UTC",
          LC_ALL: "C",
          CARGO_INCREMENTAL: "0",
          CARGO_ENCODED_RUSTFLAGS: flags.join("\x1f"),
          CC: "/usr/bin/gcc-13",
          CC_SHELL_ESCAPED_FLAGS: "1",
          CFLAGS: cflags,
        },
      });
    }
    const dir = join(target, nativeTarget, "release");
    const binaries = nativeInventory(dir, paths);
    assert.equal(source(), commit, "Source changed during native build");
    for (const name of nativeNames)
      copyFileSync(join(dir, name), join(output, name));
    const record = {
      commit,
      epoch,
      compiler,
      packages,
      cpu: nativeCpu,
      binaries,
    };
    assert.deepEqual(nativeInventory(output, paths), binaries);
    writeFileSync(receipt, JSON.stringify(record, null, 2) + "\n");
    console.log(readFileSync(receipt, "utf8").trim());
  });
}

export function verifyNative(
  dir: string,
  commit: string,
  comparison?: { path: string; epoch: string },
) {
  const receipt = join(dir, "native.json");
  const record = JSON.parse(readFileSync(receipt, "utf8"));
  assert.equal(record.commit, commit, "Wrong native source commit");
  assert.deepEqual(record.cpu, nativeCpu, "Native build CPU profiles differ");
  assert.ok(
    typeof record.epoch === "string" && /^\d+$/.test(record.epoch),
    "Native build timestamp missing or invalid",
  );
  const rust = pinnedRust();
  const compiler = record.compiler;
  assert.ok(
    typeof compiler === "string" &&
      compiler.startsWith(`rustc ${rust} `) &&
      compiler.match(/^release: (.*)$/m)?.[1] === rust &&
      compiler.match(/^host: (.*)$/m)?.[1] === nativeTarget,
    "Native build compiler or host differs",
  );
  // dpkg-query may qualify a package with its architecture. Check the full
  // inventory here. The two builders must additionally agree on every version.
  assert.ok(Array.isArray(record.packages), "Native build packages missing");
  const packages = record.packages.map((line: unknown) =>
    typeof line === "string"
      ? /^([a-z0-9.-]+)(?::amd64)?\t\S+$/.exec(line)?.[1]
      : undefined,
  );
  assert.deepEqual(
    packages.sort(),
    [...nativePackages].sort(),
    "Native build package inventory differs",
  );
  assert.deepEqual(
    record.binaries,
    nativeInventory(dir, pathMappings(root, cargo, rustup)),
    "Native release bytes differ",
  );
  if (comparison) {
    assert.equal(
      record.epoch,
      comparison.epoch,
      "Native build timestamp differs from source",
    );
    const here = statSync(receipt, { bigint: true });
    const other = statSync(comparison.path, { bigint: true });
    assert.ok(
      here.dev !== other.dev || here.ino !== other.ino,
      "Both native build records refer to the same file",
    );
    assert.deepEqual(
      record,
      JSON.parse(readFileSync(comparison.path, "utf8")),
      "Native release builds differ",
    );
  }
  return nativeNames.map((name) => ({
    name,
    target: nativeTarget,
    path: join(dir, name),
  }));
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const args = process.argv.slice(2);
  if (args.length === 0) build();
  else {
    assert.ok(
      args.length === 2 && args[0] === "--compare",
      "Use --compare OTHER_NATIVE_JSON",
    );
    const commit = source();
    verifyNative(output, commit, {
      path: args[1],
      epoch: run("git", "show", "-s", "--format=%ct", commit),
    });
    console.log("All three native binaries and the build records match.");
  }
}
