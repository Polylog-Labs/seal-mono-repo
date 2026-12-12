import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
const exec = promisify(execFile);
const builds = new Map<boolean, Promise<string>>();
/** Compile the current Rust checkout once per launcher; never run a stale executable. */
export function intentServiceBinary(release = false) {
  const existing = builds.get(release);
  if (existing) return existing;
  const build = exec(
    "cargo",
    [
      "+1.94.1",
      "build",
      ...(release ? ["--release"] : []),
      "--locked",
      "--manifest-path",
      resolve(repositoryRoot, "intent-service-rs/Cargo.toml"),
      "--target-dir",
      resolve(repositoryRoot, "intent-service-rs/target"),
      "--bin",
      "seal-intent-service",
    ],
    { cwd: repositoryRoot, timeout: 900_000, maxBuffer: 4 * 1024 * 1024 },
  )
    .then(() =>
      resolve(
        repositoryRoot,
        `intent-service-rs/target/${release ? "release" : "debug"}/seal-intent-service`,
      ),
    )
    .catch(() => {
      builds.delete(release);
      throw new Error(
        "Build the intent service with Rust 1.94.1; check Cargo dependencies and compiler output.",
      );
    });
  builds.set(release, build);
  return build;
}
