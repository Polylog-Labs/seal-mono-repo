/**
 * `just dev-fork`: the whole SEAL stack on a local fork of Ethereum mainnet.
 *
 * Deploys SealPool and its adapters against forked mainnet assets, then starts the Rust
 * relayer and the web app. Wallet transactions settle on local Anvil, chain 31337.
 *
 * Usage
 *   just dev-fork                    start; Ctrl-C stops everything
 *   just dev-fork --block 24000000   fork a fixed block: a restart reuses Anvil's cache
 *   just dev-fork --rpc-port 8545 --port 5173
 *   just dev-fork-clean              stop leftovers and delete .local/position-fork
 *
 * Upstream RPC: `ETHEREUM_MAINNET_RPC` if set (use an archive endpoint with a key for speed and
 * for sessions longer than a public node keeps history), else the Ethereum profile's `publicRpc`.
 * Only its origin is printed.
 *
 * Wallets: Anvil accounts 1 to 3 are the web app's funded test accounts. To use one, add a network
 * to your browser wallet with the printed RPC URL and printed chain ID, and import one of the
 * printed public test keys. They are public: never send real funds to them.
 *
 * State: everything lives under `.local/position-fork/` (Anvil's fork cache in `anvil-home/`,
 * the service's PostgreSQL cluster and journal in `service/`, the maker's wallet in `maker/`,
 * `config.json` and `stack.json`). Each start deploys a new pool, so it wipes all of it except
 * the fork cache.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";

const exec = promisify(execFile);
const directory = resolve(".local/position-fork");
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    block: { type: "string" },
    port: { type: "string" },
    maker: { type: "string", default: "live" },
    "chain-id": { type: "string", default: "31337" },
    "rpc-port": { type: "string" },
    upstream: { type: "string" },
  },
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const commandOf = async (pid: number) =>
  (
    await exec("ps", ["-p", String(pid), "-o", "command="]).catch(() => ({
      stdout: "",
    }))
  ).stdout.trim();

/** Stops whatever a previous run left behind, then deletes the directory. */
async function clean() {
  const stack = await readFile(join(directory, "stack.json"), "utf8")
    .then((text) => JSON.parse(text))
    .catch(() => undefined);
  if (stack?.pid && stack.pid !== process.pid && alive(stack.pid)) {
    if (!(await commandOf(stack.pid)).includes("position-fork"))
      throw new Error(
        `PID ${stack.pid} is not this stack's launcher; remove ${directory} by hand.`,
      );
    console.log(`Stopping the running stack (PID ${stack.pid})…`);
    process.kill(stack.pid, "SIGTERM");
    for (let i = 0; i < 60 && alive(stack.pid); i++)
      await new Promise((r) => setTimeout(r, 500));
  }
  for (const { pid, command } of stack?.processes ?? [])
    if (alive(pid) && (await commandOf(pid)) === command) {
      console.log(
        `Stopping leftover ${command.split(" ")[0].split("/").pop()} (PID ${pid})`,
      );
      process.kill(pid, "SIGTERM");
      for (let i = 0; i < 20 && alive(pid); i++)
        await new Promise((r) => setTimeout(r, 250));
      if (alive(pid)) process.kill(pid, "SIGKILL");
    }
  const data = join(directory, "service/postgres/data");
  if (existsSync(join(data, "postmaster.pid"))) {
    const bin =
      process.env.SEAL_LOCAL_PG_BIN ||
      (await exec("pg_config", ["--bindir"]).then(
        (r) => r.stdout.trim(),
        () => "/opt/homebrew/opt/postgresql@17/bin",
      ));
    console.log("Stopping the fork's PostgreSQL cluster…");
    await exec(join(bin, "pg_ctl"), [
      "-D",
      data,
      "-m",
      "immediate",
      "stop",
    ]).catch(() => {});
  }
  await rm(directory, { recursive: true, force: true });
  if (existsSync(directory))
    throw new Error(`${directory} could not be deleted`);
  console.log(
    `Deleted ${directory} (fork cache, PostgreSQL cluster, journal, wallets and keys).`,
  );
}

if (positionals[0] === "clean") {
  await clean();
  process.exit(0);
}

// Loaded only to start: `clean` must work even when the SDK or the web app does not build.
const { assetsLine, describeAccounts, startForkEnvironment } = await import(
  "../lib/position-fork.ts"
);
const stale = await readFile(join(directory, "stack.json"), "utf8")
  .then((text) => JSON.parse(text))
  .catch(() => undefined);
if (
  stale?.pid &&
  alive(stale.pid) &&
  (await commandOf(stale.pid)).includes("position-fork")
)
  throw new Error(
    `A fork stack is already running (PID ${stale.pid}). Stop it, or run just dev-fork-clean.`,
  );

const maker = values.maker;
if (maker !== "live" && maker !== "paper" && maker !== "off")
  throw new Error("Use --maker live, paper or off");
const environment = await startForkEnvironment(directory, {
  maker,
  chainId: Number(values["chain-id"]) as 31337 | 31339,
  upstream: values.upstream,
  marketRpc: process.env.SEAL_FORK_MARKET_RPC,
  block: values.block ? Number(values.block) : undefined,
  rpcPort: Number(values["rpc-port"] ?? process.env.SEAL_FORK_RPC_PORT ?? 0),
  webPort: Number(values.port ?? process.env.SEAL_POSITION_WEB_PORT ?? 5173),
});
const { stack } = environment;
console.log(`
Ethereum mainnet fork ready in ${stack.startupSeconds}s (block ${stack.forkBlock}, upstream ${stack.upstream})
  Web app        ${stack.webUrl}   (Devnet fork; connect a browser wallet with a test key below)
  RPC            ${stack.rpcUrl}   chain ID ${stack.chainId}
  Intent service ${stack.relayerUrl}   (relays for the SealPool)
  SealPool       ${stack.sealPool.pool}   (hash-based; config.json "sealPool")
  Route solver   ${stack.routeSolver}
  RFQ adapter    ${stack.rfqAdapter}
  RFQ maker      ${stack.maker?.status ?? "off"}
  Positions      ${stack.positions.map((p: any) => `${p.symbol}${p.mode === "aave" ? " (Aave)" : ""}`).join(", ")}

Anvil test accounts (public keys; 1-8 also hold ${assetsLine()}):
${describeAccounts(Object.values(stack.accounts) as string[]).join("\n")}

State: ${directory}. Ctrl-C stops everything; just dev-fork-clean deletes it.`);
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    console.log("\nStopping the fork stack…");
    void environment.stop().finally(() => process.exit(0));
  });
await new Promise(() => {});
