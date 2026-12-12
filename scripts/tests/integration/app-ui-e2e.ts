// Start a SealPool fork, run the production wallet in Chromium, then stop the services.
// Use --serve to keep the stack running, --restore-db to rehearse a restore,
// or --failover-rpc to rehearse a provider outage before a second browser run.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { JsonRpcProvider } from "ethers";
import {
  appArtifacts,
  takeAppBinaries,
} from "../../lib/batch-qualification.ts";
import { startForkEnvironment } from "../../lib/position-fork.ts";
import { repositoryRoot } from "../../lib/intent-service-binary.ts";
import { rehearseRpcFailover } from "./relayer-rpc-failover.ts";
import { rehearseRelayerRestore } from "./relayer-restore.ts";
import { rehearseBuilderFallback } from "./rfq-builder-fork.ts";

const args = process.argv.slice(2);
const appBinaries = takeAppBinaries(args);
const serve = args.includes("--serve");
const restore = args.includes("--restore-db");
const failover = args.includes("--failover-rpc");
const builderFallback = args.includes("--builder-fallback");
const playwrightArgs = args.filter(
  (arg) =>
    ![
      "--serve",
      "--restore-db",
      "--failover-rpc",
      "--builder-fallback",
    ].includes(arg),
);
if (builderFallback && (serve || restore || failover || playwrightArgs.length))
  throw new Error(
    "Run --builder-fallback alone to exercise the two-proof RFQ.",
  );
if (builderFallback)
  playwrightArgs.push(
    "rfq.spec.ts",
    "--grep",
    "the local maker quotes USDC for WETH",
  );
if (serve && (restore || failover))
  throw new Error("Recovery drills need a completed browser run.");
const rpcFile = resolve(repositoryRoot, ".local/mainnet-rpc.env");
const upstream =
  process.env.SEAL_FORK_RPC_URL ||
  process.env.ETHEREUM_MAINNET_RPC ||
  (existsSync(rpcFile)
    ? readFileSync(rpcFile, "utf8").match(
        /^(?:export\s+)?ETHEREUM_MAINNET_RPC=["']?([^"'\s]+)/m,
      )?.[1]
    : undefined);
if (!upstream)
  throw new Error(
    "Set SEAL_FORK_RPC_URL to an Ethereum mainnet RPC (an archive endpoint), or write .local/mainnet-rpc.env.",
  );
const block = process.env.SEAL_FORK_BLOCK
  ? Number(process.env.SEAL_FORK_BLOCK)
  : await (async () => {
      const source = new JsonRpcProvider(upstream, 1, { staticNetwork: true });
      try {
        const finalized = await source.getBlock("finalized");
        if (!finalized?.hash)
          throw new Error("Ethereum RPC did not return a finalized block.");
        return finalized.number;
      } finally {
        source.destroy();
      }
    })();
if (!Number.isSafeInteger(block) || block <= 0)
  throw new Error("SEAL_FORK_BLOCK must be a mainnet block number.");

const directory = resolve(repositoryRoot, ".local/app-ui-e2e");
const artifacts = appBinaries && (await appArtifacts(appBinaries));
if (artifacts) console.log("APP_BINARIES", JSON.stringify(artifacts));
const started = Date.now();
// Each start deploys a new pool and wipes the directory but Anvil's fork cache.
const environment = await startForkEnvironment(directory, {
  appBinaries,
  upstream,
  // The upstream is an archive endpoint: market quotes read it at the fork block, not Anvil.
  marketRpc: upstream,
  block,
});
const { config, service, stack } = environment;
if (!stack.webUrl) {
  await environment.stop();
  throw new Error("The app integration test needs the wallet web server.");
}
const description = {
  url: stack.webUrl.replace(/\/$/, ""),
  rpcUrl: config.rpcUrl,
  relayerUrl: service.url,
  executor: service.runtime.executor,
  directory,
  serviceLog: join(directory, "service/intent-service.log"),
  maker: stack.maker,
  routeSolver: stack.routeSolver,
  forkBlock: stack.forkBlock,
  config,
};
const descriptionPath = join(directory, "app-ui.json");
await writeFile(descriptionPath, JSON.stringify(description, null, 2) + "\n");
console.log(
  `Fork ready in ${Math.round((Date.now() - started) / 1000)} s (block ${stack.forkBlock}): app ${description.url}, relayer ${service.url}, chain ${config.rpcUrl}.`,
);

let exitCode = 0;
const stop = () => environment.stop().catch(() => undefined);
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    void stop().finally(() => process.exit(130));
  });
try {
  if (serve) {
    console.log(
      `Run the specs against it with:\n  SEAL_APP_INTEGRATION=${descriptionPath} node_modules/.bin/playwright test --config apps/web/playwright.integration.config.ts`,
    );
    await new Promise(() => {});
  }
  const runBrowser = (beforeRecovery = false) =>
    new Promise<number>((done) => {
      const child = spawn(
        join(repositoryRoot, "node_modules/.bin/playwright"),
        [
          "test",
          "--config",
          "apps/web/playwright.integration.config.ts",
          ...(beforeRecovery ? ["hash-based-core.spec.ts"] : playwrightArgs),
        ],
        {
          cwd: repositoryRoot,
          stdio: "inherit",
          env: {
            ...process.env,
            SEAL_APP_INTEGRATION: descriptionPath,
            SEAL_BEFORE_RECOVERY: beforeRecovery ? "1" : "0",
          },
        },
      );
      child.on("exit", (code, signal) => done(code ?? (signal ? 1 : 0)));
    });
  exitCode = builderFallback
    ? await rehearseBuilderFallback(environment, directory, runBrowser)
    : await runBrowser(restore || failover);
  if ((restore || failover) && exitCode === 0) {
    if (restore) await rehearseRelayerRestore(service, directory);
    if (failover) await rehearseRpcFailover(service);
    // Fresh accounts execute through the recovered service using the original executor journal.
    exitCode = await runBrowser();
  }
  if (appBinaries)
    assert.deepEqual(
      await appArtifacts(appBinaries),
      artifacts,
      "Wallet rehearsal inputs changed",
    );
  console.log(
    `${exitCode === 0 ? "PASS" : "FAIL"}: app UI integration in ${Math.round((Date.now() - started) / 1000)} s. Relayer log: ${description.serviceLog}`,
  );
} finally {
  await stop();
}
process.exit(exitCode);
