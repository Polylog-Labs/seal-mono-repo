/** Run the reviewed core release from a newer checkout without changing its plan. */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import {
  clearSigningKeys,
  mainnetCommit as commit,
  selectForge,
} from "./make-tools.ts";

// The plan covers the exact Git commit. Never approve a digest supplied by a preflight.
const plans = {
  ethereum: "d98ef5d524e48ea66d08005679f182db1f43c206df086a21b6965911e5ced0af",
  base: "ae77b2c47a52b79b2e03af831dd51e0ab70ebca90714f4f5d177798f289f4930",
};
const root = fileURLToPath(new URL("../../", import.meta.url));
const release = commit.slice(0, 9);
const checkout = join(root, ".local", "deploy-" + release);

function stop(message: string): never {
  console.error(message);
  process.exit(1);
}

function run(
  command: string,
  args: string[],
  cwd = checkout,
  env = process.env,
) {
  const result = spawnSync(command, args, { cwd, env, stdio: "inherit" });
  if (result.error) stop(`Cannot run ${command}. Check your installation.`);
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function prepare() {
  if (!existsSync(join(checkout, ".git"))) {
    console.log(`Preparing the reviewed release ${release} in ${checkout}`);
    run("git", ["worktree", "add", "--detach", checkout, commit], root);
  }
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: checkout, encoding: "utf8" }).trim();
  if (git("rev-parse", "HEAD") !== commit || git("status", "--porcelain"))
    stop(`Expected a clean checkout of ${commit} in ${checkout}.`);
  run("just", ["check-launch-freeze"]);
  if (!existsSync(join(checkout, "node_modules/.package-lock.json")))
    run("just", ["install", "--ignore-scripts", "--no-audit", "--no-fund"]);
  console.log(
    "Checking the contract build. The first build can take a few minutes.",
  );
  run("just", ["build-contracts", "--quiet"]);
}

function settings(): ReturnType<typeof parseEnv> {
  const path = join(root, ".env");
  if (!existsSync(path)) return {};
  try {
    return parseEnv(readFileSync(path, "utf8"));
  } catch {
    stop("Cannot read the repository root .env file.");
  }
}

async function budgetFor(name: string, value: string | undefined) {
  if (!value) {
    if (!process.stdin.isTTY)
      stop(`Set ${name} to the approved total in ETH or run in a terminal.`);
    const input = createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    try {
      value = (await input.question("Approved total budget in ETH: ")).trim();
    } finally {
      input.close();
    }
  }
  if (!/^\d+(?:\.\d{1,18})?$/.test(value) || !/[1-9]/.test(value))
    stop(
      `${name} must be a positive ETH amount with at most 18 decimal places.`,
    );
  return value;
}

process.umask(0o077);
clearSigningKeys();
const [action, network] = (process.argv[2] ?? "").split("-");
if (
  (network !== "ethereum" && network !== "base") ||
  (action !== "preflight" && action !== "deploy") ||
  process.argv[2] !== `${action}-${network}` ||
  process.argv.length !== 3
)
  stop("Use make deploy-ethereum or make deploy-base.");

const file = settings();
const prefix = network === "ethereum" ? "ETH" : "BASE";
const rpc =
  network === "ethereum" ? "ETHEREUM_MAINNET_RPC" : "BASE_MAINNET_RPC";
const args = ["--experimental-strip-types", `scripts/deploy/${network}.ts`];
const env: NodeJS.ProcessEnv = {};
if (file[rpc]) env[rpc] = file[rpc];

if (action === "deploy") {
  const key = file.DEPLOYER_KEY?.replace(/^0x/i, "");
  if (!key || !/^[0-9a-f]{64}$/i.test(key))
    stop(
      "Set DEPLOYER_KEY in the repository root .env to the deployer's 32-byte hex key.",
    );
  const directory = resolve(
    process.env[prefix + "_RUN"] ||
      join(homedir(), ".local/share/seal-mainnet", release, network),
  );
  const chain = network === "base" ? "Base (8453)" : "Ethereum (1)";
  console.log(
    `Live mainnet deployment on ${chain} from ${release}.\nRun directory: ${directory}`,
  );
  const name = prefix + "_BUDGET_ETH";
  const budget = await budgetFor(name, file[name] ?? process.env[name]);
  args.push(
    "--directory",
    directory,
    "--broadcast",
    "--plan-sha256",
    plans[network],
    "--budget",
    budget,
  );
  env.SEAL_DEPLOYER_PRIVATE_KEY = "0x" + key;
}

selectForge();
prepare();
run(process.execPath, args, checkout, { ...process.env, ...env });
