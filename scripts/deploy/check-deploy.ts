/** Local checks only. Do not load .env, install packages or invoke a network driver. */
import { spawnSync } from "node:child_process";
import { clearSigningKeys, mainnetCommit, selectForge } from "./make-tools.ts";

clearSigningKeys();
console.log(`Node.js ${process.versions.node}`);

function probe(command: string, args = ["--version"]) {
  const result = spawnSync(command, args, { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

function problem(message: string) {
  console.error(message);
  process.exitCode = 1;
}

const git = probe("git");
if (!git) problem("Install Git and put it on PATH.");
else if (
  probe("git", ["cat-file", "-e", mainnetCommit + "^{commit}"]) === undefined
)
  problem(
    `Missing release ${mainnetCommit.slice(0, 9)}. Use a full clone. For a shallow clone, run git fetch --unshallow.`,
  );
else console.log(`${git} with release ${mainnetCommit.slice(0, 9)}`);

const npm = probe("npm");
if (npm) console.log(`npm ${npm}`);
else problem("Install npm with Node.js and put it on PATH.");

const just = probe("just");
if (just === "just 1.59.0") console.log(just);
else problem(`Install just 1.59.0 (found ${just || "no just"} on PATH).`);

const python = probe("python3", [
  "-I",
  "-c",
  "from fcntl import flock; import sys; print(sys.version.split()[0])",
]);
if (python) console.log(`Python ${python} with fcntl.flock`);
else problem("Install Python 3 with fcntl.flock for deployment journal locks.");

selectForge();
if (process.exitCode) process.exit(1);

console.log("Checking the launch freeze and STARK prover.");
const check = spawnSync("just", ["check-launch-freeze", "check-stark-prover"], {
  stdio: "inherit",
});
if (check.status !== 0) {
  console.error(
    "Check the frozen files and prover in a full clone of the repository.",
  );
  process.exit(1);
}
console.log(
  "Laptop checks passed. No key or network checks ran.\n" +
    "For the build and network, run make preflight-sepolia, make preflight-ethereum or make preflight-base.",
);
