/** Prepare a fresh checkout and invoke the Sepolia driver with its existing signer and journal checks. */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { clearSigningKeys, selectForge } from "./make-tools.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));

function stop(message: string): never {
  console.error(message);
  process.exit(1);
}

function run(command: string, args: string[], env = process.env) {
  const result = spawnSync(command, args, { cwd: root, env, stdio: "inherit" });
  if (result.error) stop(`Cannot run ${command}. Check your installation.`);
  if (result.status !== 0) process.exit(result.status ?? 1);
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

process.umask(0o077);
const target = process.argv[2];
const deploy = target === "deploy-sepolia";
if (process.argv.length !== 3 || (!deploy && target !== "preflight-sepolia"))
  stop("Use make preflight-sepolia or make deploy-sepolia.");

// Do not forward signing keys to the build or rely on a signer's shell environment.
clearSigningKeys();
const file = settings();
const rpc = file.SEAL_SEPOLIA_RPC_URL || process.env.SEAL_SEPOLIA_RPC_URL;
delete process.env.SEAL_SEPOLIA_RPC_URL;
const env: NodeJS.ProcessEnv = {};
if (rpc) {
  if (!URL.canParse(rpc) || new URL(rpc).protocol !== "https:")
    stop("Use an HTTPS URL for SEAL_SEPOLIA_RPC_URL.");
  env.SEAL_SEPOLIA_RPC_URL = rpc;
}

const args = ["--experimental-strip-types", "scripts/deploy/sepolia.ts"];
if (deploy) {
  const key = file.DEPLOYER_KEY?.replace(/^0x/i, "");
  if (!key || !/^[0-9a-f]{64}$/i.test(key))
    stop(
      "Set DEPLOYER_KEY in the repository root .env to the Sepolia deployer's 32-byte hex key.",
    );
  const directory = resolve(
    root,
    process.env.SEPOLIA_RUN || ".local/sepolia-release",
  );
  console.log(
    `Live Ethereum Sepolia deployment (11155111).\nRun directory: ${directory}`,
  );
  args.push("--broadcast", "--directory", directory);
  env.SEAL_TESTNET_PRIVATE_KEY = "0x" + key;
} else {
  args.push("--public-preflight");
}

selectForge();
run("just", ["check-launch-freeze", "check-stark-prover"]);
if (!existsSync(join(root, "node_modules/.package-lock.json")))
  run("just", ["install", "--ignore-scripts", "--no-audit", "--no-fund"]);
console.log(
  "Checking the contract build. The first build can take a few minutes.",
);
run("just", ["build-contracts", "--quiet"]);
run(process.execPath, args, { ...process.env, ...env });
