/** Run the reviewed core and margin drivers from a newer checkout. */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import {
  clearSigningKeys,
  coreRunDirectory,
  mainnetCommit as commit,
  selectForge,
} from "./make-tools.ts";

// The plan covers the exact Git commit. Never approve a digest supplied by a preflight.
const plans = {
  ethereum: "d98ef5d524e48ea66d08005679f182db1f43c206df086a21b6965911e5ced0af",
  base: "ae77b2c47a52b79b2e03af831dd51e0ab70ebca90714f4f5d177798f289f4930",
};
// These plans additionally commit to each finalized launch wallet. Keep
// the pinned driver's comparison before it opens the live signer.
const marginPlans = {
  ethereum: "f082e8b2dadb8e7b70dfd4d9f0d8aee5567dbba55a0e9b4f4a1857186717e93f",
  base: "8355d9a62e499565df960618bbb13070cc3e1b6ded0c8d01aba5c10b31815df1",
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

function checkRelease() {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: checkout, encoding: "utf8" }).trim();
  if (git("rev-parse", "HEAD") !== commit || git("status", "--porcelain"))
    stop(`Expected a clean checkout of ${commit} in ${checkout}.`);
}

function prepare() {
  if (!existsSync(join(checkout, ".git"))) {
    console.log(`Preparing the reviewed release ${release} in ${checkout}`);
    run("git", ["worktree", "add", "--detach", checkout, commit], root);
  }
  checkRelease();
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

// Match only the pinned driver's sanitized errors. A failed estimate or
// read can be temporary. A mined revert, budget or nonce failure must stop.
function canRetry(line: string) {
  const prefix = network + " deployment stopped while ";
  if (!line.startsWith(prefix)) return false;
  const stage = line.slice(prefix.length);
  return (
    /^(?:signing or confirming \w+|rechecking gas, budget and account state for \w+)\. Contract call or gas estimate reverted\.$/.test(
      stage,
    ) ||
    /^[\w ,']+\. RPC unavailable\. Retry with the same deployment directory\.$/.test(
      stage,
    )
  );
}

function journalDigest() {
  try {
    const bytes = readFileSync(join(directory, "deployment-journal.json"));
    if (bytes.length) return createHash("sha256").update(bytes).digest("hex");
  } catch {
    // Never start a fresh journal during an automatic retry.
  }
}

// Keep each attempt's counters separate. The pinned driver replays receipts
// from the start and reports cumulative spending, including Base fees.
async function attempt(
  args: string[],
  env: NodeJS.ProcessEnv,
  total: number,
  signal: AbortSignal,
) {
  const child = spawn(process.execPath, args, {
    cwd: checkout,
    env,
    stdio: ["inherit", "inherit", "pipe"],
  });
  const forward = () => child.kill(signal.reason);
  signal.addEventListener("abort", forward, { once: true });
  const addresses = new Map<string, string>();
  let cost = "";
  let failure = "";
  let phase = "Checking the network, Safe, journal and first creation.";
  const start = Date.now();
  console.error(phase);
  const heartbeat = setInterval(() => {
    const elapsed = Math.floor((Date.now() - start) / 1000);
    console.error(
      `[${addresses.size}/${total} verified, ${elapsed}s elapsed] ${phase}`,
    );
  }, 30_000);
  const lines = createInterface({ input: child.stderr, crlfDelay: Infinity });
  lines.on("line", (line) => {
    if (line.trim()) failure = line;
    const verified =
      /^Verified (\w+) at (0x[\da-fA-F]{40}) in block \d+\. (Spent [\d.]+ of [\d.]+ ETH\.)$/.exec(
        line,
      );
    if (verified) {
      addresses.set(verified[1], verified[2]);
      cost = verified[3];
      console.error(`[${addresses.size}/${total}] ${line}`);
      phase = "Checking the next creation, gas and account state.";
      if (addresses.size === total) {
        phase = margin
          ? "Rechecking receipts and saving margin-receipts.json."
          : "Rechecking receipts, contracts, the Safe and listing events before saving deployment-candidate.json and safe-launch.json.";
        console.error(`${phase} Wait for the final summary before exiting.`);
      }
    } else if (line.startsWith("Submitted ")) {
      console.error(`[${addresses.size + 1}/${total}] ${line}`);
      phase = `Waiting for the receipt and confirmations for ${line.split(" ")[1]}.`;
    } else {
      if (line.startsWith("Waiting for gas"))
        phase = "Waiting for gas below the fee limit.";
      console.error(line);
    }
  });
  const status = await new Promise<number>((done) => {
    child.once("error", () => stop("Cannot start the deployment driver."));
    child.once("close", (code) => done(code ?? 1));
  });
  clearInterval(heartbeat);
  signal.removeEventListener("abort", forward);
  if (status === 0 && addresses.size === total && !signal.aborted) {
    console.error(
      `Deployment complete. ${total} creation transactions verified. ${cost}`,
    );
    for (const [name, address] of addresses)
      console.error(`  ${name}  ${address}`);
  }
  return { status, failure };
}

async function showDeployment(
  args: string[],
  env: NodeJS.ProcessEnv,
  total: number,
) {
  // A signal to Make must stop both the child and any pending restart.
  const controller = new AbortController();
  const cancel = (signal: NodeJS.Signals) => controller.abort(signal);
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const s of signals) process.on(s, cancel);
  try {
    const { signal } = controller;
    const waits = [15, 30, 60];
    for (let i = 0; ; i++) {
      const { status, failure } = await attempt(args, env, total, signal);
      if (status === 0 && !signal.aborted) return;
      if (
        signal.aborted ||
        status !== 1 ||
        !canRetry(failure) ||
        i >= waits.length
      )
        break;
      const digest = journalDigest();
      if (!digest) break;
      console.error(
        `Retry ${i + 1}/${waits.length} in ${waits[i]}s with the same journal and total budget. Confirmed steps will be rechecked. Ctrl+C cancels.`,
      );
      await delay(waits[i] * 1000, undefined, { signal }).catch((error) => {
        if (!signal.aborted) throw error;
      });
      if (signal.aborted) break;
      checkRelease();
      if (journalDigest() !== digest) {
        console.error(
          "The journal changed during the wait. Check the run directory before resuming.",
        );
        break;
      }
    }
  } finally {
    for (const s of signals) process.off(s, cancel);
  }
  stop("Keep the original run directory and journal for a retry.");
}

// Only a margin preflight may prepare a missing wallet. Run the original
// finalizer against the saved files, with the reviewed activation nonce.
// Never put an operator's private RPC URL in a wallet record.
async function prepareWallet(env: NodeJS.ProcessEnv) {
  const temp = mkdtempSync(join(tmpdir(), "seal-margin-"));
  const site = join(temp, "site.json");
  const phase =
    "Checking finalized " +
    network +
    " receipts, Safe execution and positions before preparing mainnet-config.json.";
  console.error(phase);
  const heartbeat = setInterval(() => console.error(phase), 30_000);
  let ok = false;
  try {
    writeFileSync(
      site,
      JSON.stringify({
        rpcUrl: publicRpc,
        relayerUrl: "https://intent.sealpool.app",
      }),
    );
    ok = await new Promise<boolean>((done) => {
      const child = spawn(
        process.execPath,
        [
          ...driver,
          "--directory",
          core,
          "--finalize",
          "--nonce",
          "0",
          "--site",
          site,
        ],
        { cwd: checkout, env, stdio: ["ignore", "ignore", "inherit"] },
      );
      child.once("error", () => done(false));
      child.once("close", (code) => done(code === 0));
    });
  } finally {
    clearInterval(heartbeat);
    rmSync(temp, { recursive: true, force: true });
  }
  if (!ok || !existsSync(wallet))
    stop(
      "Core finalization failed. Check that Safe activation is finalized and retry the same margin preflight.",
    );
  console.error(
    "Saved local core records. Check the wallet endpoints separately before publication.",
  );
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
const driver = ["--experimental-strip-types", `scripts/deploy/${network}.ts`];
const args = [...driver];
const env: NodeJS.ProcessEnv = {};
const publicRpc = "https://" + network + "-rpc.publicnode.com";
const endpoint =
  file[rpc] || process.env[rpc] || (margin ? publicRpc : undefined);
delete process.env.ETHEREUM_MAINNET_RPC;
delete process.env.BASE_MAINNET_RPC;
if (endpoint) env[rpc] = endpoint;

const core = coreRunDirectory(network);
const runPrefix = margin ? prefix + "_MARGIN" : prefix;
const directory = margin
  ? resolve(process.env[runPrefix + "_RUN"] || core + "-margin")
  : core;
const wallet = join(core, "mainnet-config.json");
const needsWallet = margin && action === "preflight" && !existsSync(wallet);
if (margin) {
  if (needsWallet) {
    for (const name of ["deployment-candidate.json", "safe-launch.json"])
      if (!existsSync(join(core, name)))
        stop(
          "Missing " +
            join(core, name) +
            ". Use the original core run directory.",
        );
  } else if (!existsSync(wallet))
    stop(
      `Missing ${wallet}. Run make preflight-${network}-margin to finalize the core first. Set ${prefix}_RUN if it is elsewhere.`,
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
  const planName = runPrefix + "_PLAN";
  const plan = margin
    ? (file[planName] ?? process.env[planName] ?? marginPlans[network])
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
if (needsWallet) await prepareWallet(driverEnv);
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
        margin ? wallet : undefined,
      ),
    );
  } catch {
    // RPC errors can include the operator's endpoint and request data.
    console.error(
      "ETH estimate unavailable. Retry the preflight with a working RPC before choosing a budget.",
    );
  }
}
