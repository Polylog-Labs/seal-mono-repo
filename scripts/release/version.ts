import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const contents = readFileSync(
  new URL("../../VERSION", import.meta.url),
  "utf8",
);
const version = contents.trimEnd();
const number = "(?:0|[1-9][0-9]*)";
const identifier = "(?:[0-9]*[a-zA-Z-][0-9a-zA-Z-]*|" + number + ")";
const build = "[0-9a-zA-Z-]+";
const semver = new RegExp(
  `^${number}\\.${number}\\.${number}(?:-${identifier}(?:\\.${identifier})*)?(?:\\+${build}(?:\\.${build})*)?$`,
);

if (contents !== `${version}\n` || !semver.test(version)) {
  throw new Error(
    "VERSION must contain one semantic version followed by a newline.",
  );
}

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === "--verify-tag") {
  const git = (...args: string[]) =>
    execFileSync("git", args, { encoding: "utf8" });
  const ref = `refs/tags/v${version}`;
  if (
    git("cat-file", "-t", ref) !== "tag\n" ||
    git("rev-parse", `${ref}^{commit}`) !== git("rev-parse", "HEAD") ||
    git("show", "HEAD:VERSION") !== contents
  ) {
    throw new Error(
      `Expected annotated tag v${version} at HEAD with matching VERSION.`,
    );
  }
} else if (args.length > 0) {
  throw new Error("Usage: just release-version [--verify-tag]");
}

console.log(version);
