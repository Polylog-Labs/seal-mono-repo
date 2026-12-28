/** Run the reviewed core and margin drivers from a newer checkout. */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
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

async function approval(name: string, prompt: string) {
  const value = file[name] ?? process.env[name];
  if (value) return value;
  if (!process.stdin.isTTY) stop(`Set ${name} or run in a terminal. ${prompt}`);
  const input = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    return (await input.question(prompt + ": ")).trim();
  } finally {
    input.close();
  }
}

// Presentation only. Keep the pinned driver's JSON on stdout and its exact
// cumulative costs, including Base data and operator fees. A retry rechecks
// receipts from the start, so never add a previous run's spend to these totals.
async function showDeployment(
  args: string[],
  env: NodeJS.ProcessEnv,
  total: number,
) {
  const child = spawn(process.execPath, args, {
    cwd: checkout,
    env,
    stdio: ["inherit", "inherit", "pipe"],
  });
  // A stop sent to Make can reach only the launcher. Do not orphan a signer.
  const forward = (signal: NodeJS.Signals) => child.kill(signal);
  process.once("SIGINT", forward);
  process.once("SIGTERM", forward);
  process.once("SIGHUP", forward);
  const addresses = new Map<string, string>();
  let cost = "";
  const lines = createInterface({ input: child.stderr, crlfDelay: Infinity });
  lines.on("line", (line) => {
    const verified =
      /^Verified (\w+) at (0x[\da-fA-F]{40}) in block \d+\. (Spent [\d.]+ of [\d.]+ ETH\.)$/.exec(
        line,
      );
    if (verified) {
      addresses.set(verified[1], verified[2]);
      cost = verified[3];
      console.error(`[${addresses.size}/${total}] ${line}`);
    } else if (line.startsWith("Submitted ")) {
      console.error(`[${addresses.size + 1}/${total}] ${line}`);
    } else console.error(line);
  });
  const status = await new Promise<number>((done) => {
    child.once("error", () => stop("Cannot start the deployment driver."));
    child.once("close", (code) => done(code ?? 1));
  });
  process.off("SIGINT", forward);
  process.off("SIGTERM", forward);
  process.off("SIGHUP", forward);
  if (status !== 0) {
    console.error("Keep the original run directory and journal for a retry.");
    process.exit(status);
  }
  if (addresses.size === total) {
    console.error(
      `Deployment complete. ${total} creation transactions verified. ${cost}`,
    );
    for (const [name, address] of addresses)
      console.error(`  ${name}  ${address}`);
  }
}

process.umask(0o077);
clearSigningKeys();
const [action, network, extension] = (process.argv[2] ?? "").split("-");
const margin = extension === "margin";
if (
  (network !== "ethereum" && network !== "base") ||
  (action !== "preflight" &&
    action !== "deploy" &&
    !(margin && (action === "verify" || action === "finalize"))) ||
  process.argv[2] !== `${action}-${network}${margin ? "-margin" : ""}` ||
  process.argv.length !== 3
)
  stop("Use the Ethereum or Base Make targets in scripts/deploy/README.md.");

const file = settings();
const creations = margin ? 4 : 18;
const prefix = network === "ethereum" ? "ETH" : "BASE";
const rpc =
  network === "ethereum" ? "ETHEREUM_MAINNET_RPC" : "BASE_MAINNET_RPC";
const args = ["--experimental-strip-types", `scripts/deploy/${network}.ts`];
const env: NodeJS.ProcessEnv = {};
const endpoint = file[rpc] || process.env[rpc];
delete process.env.ETHEREUM_MAINNET_RPC;
delete process.env.BASE_MAINNET_RPC;
if (endpoint) env[rpc] = endpoint;

const core = resolve(
  process.env[prefix + "_RUN"] ||
    join(homedir(), ".local/share/seal-mainnet", release, network),
);
const runPrefix = margin ? prefix + "_MARGIN" : prefix;
const directory = margin
  ? resolve(process.env[runPrefix + "_RUN"] || core + "-margin")
  : core;
if (margin) {
  const wallet = join(core, "mainnet-config.json");
  if (!existsSync(wallet))
    stop(
      `Missing ${wallet}. Verify the core, complete Safe activation and finalize the core first. Set ${prefix}_RUN if it is elsewhere.`,
    );
  if (
    (existsSync(directory) && realpathSync(directory) === realpathSync(core)) ||
    existsSync(join(directory, "deployment-candidate.json"))
  )
    stop(`Use a separate ${runPrefix}_RUN directory for margin.`);
  if (
    (action === "verify" || action === "finalize") &&
    !existsSync(join(directory, "margin-receipts.json"))
  )
    stop(
      `Missing margin-receipts.json in ${directory}. Check ${runPrefix}_RUN.`,
    );
  args.push("--margin", wallet);
  if (action === "verify" || action === "finalize") args.push("--" + action);
}
if (margin || action === "deploy") args.push("--directory", directory);

if (action === "deploy") {
  const key = file.DEPLOYER_KEY?.replace(/^0x/i, "");
  if (!key || !/^[0-9a-f]{64}$/i.test(key))
    stop(
      "Set DEPLOYER_KEY in the repository root .env to the deployer's 32-byte hex key.",
    );
  const chain = network === "base" ? "Base (8453)" : "Ethereum (1)";
  console.log(
    `Live ${margin ? "margin" : "core"} deployment on ${chain} from ${release}.\nRun directory: ${directory}`,
  );
  // The margin plan also commits to the exact finalized wallet bytes.
  const plan = margin
    ? await approval(runPrefix + "_PLAN", "Approved margin plan SHA-256")
    : plans[network];
  if (!/^[0-9a-f]{64}$/.test(plan))
    stop(
      `Set ${runPrefix}_PLAN to the reviewed planSha256 from make preflight-${network}-margin.`,
    );
  const name = runPrefix + "_BUDGET_ETH";
  const budget = await approval(name, "Approved total budget in ETH");
  if (!/^\d+(?:\.\d{1,18})?$/.test(budget) || !/[1-9]/.test(budget))
    stop(
      `${name} must be a positive ETH amount with at most 18 decimal places.`,
    );
  args.push("--broadcast", "--plan-sha256", plan, "--budget", budget);
  console.log(
    `Budget ${budget} ETH for ${creations} creation transactions, including any already confirmed.`,
  );
  env.SEAL_DEPLOYER_PRIVATE_KEY = "0x" + key;
}

selectForge();
prepare();
const driverEnv = { ...process.env, ...env };
if (action === "deploy") await showDeployment(args, driverEnv, creations);
else run(process.execPath, args, checkout, driverEnv);

// Only a successful, keyless preflight gets a quote. Keep the plan on stdout.
if (action === "preflight") {
  try {
    const { estimateSpend } = await import("./estimate.ts");
    console.error(
      await estimateSpend(
        checkout,
        network,
        endpoint,
        margin ? join(core, "mainnet-config.json") : undefined,
      ),
    );
  } catch {
    // RPC errors can include the operator's endpoint and request data.
    console.error(
      "ETH estimate unavailable. Retry the preflight with a working RPC before choosing a budget.",
    );
  }
}
