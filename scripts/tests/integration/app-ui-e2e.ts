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
import { selectForkBlock } from "../support/fork-prices.ts";
import { rehearseRpcFailover } from "./relayer-rpc-failover.ts";
import { rehearseRelayerRestore } from "./relayer-restore.ts";
import { rehearseBuilderFallback } from "./rfq-builder-fork.ts";

const args = process.argv.slice(2);
const appBinaries = takeAppBinaries(args);
const serve = args.includes("--serve");
const restore = args.includes("--restore-db");
const failover = args.includes("--failover-rpc");
const stableMaker = args.includes("--stable-maker");
const margin = args.includes("--margin");
const builderModes = ["fallback", "restart", "expiry"] as const;
const builders = builderModes.filter((mode) =>
  args.includes(`--builder-${mode}`),
);
const builder = builders[0];
const playwrightArgs = args.filter(
  (arg) =>
    ![
      "--serve",
      "--restore-db",
      "--failover-rpc",
      ...builderModes.map((mode) => `--builder-${mode}`),
      "--stable-maker",
      "--margin",
    ].includes(arg),
);
if (stableMaker && !serve) playwrightArgs.push("stable-market.spec.ts");
if (
  builder &&
  (builders.length > 1 || serve || restore || failover || playwrightArgs.length)
)
  throw new Error("Run exactly one builder drill on its own.");
if (builder)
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
const source = new JsonRpcProvider(upstream, 1, { staticNetwork: true });
const block = await selectForkBlock(
  source,
  process.env.SEAL_FORK_BLOCK,
  process.env.SEAL_FORK_MIN_PRICE_SECONDS,
).finally(() => source.destroy());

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
  stableMaker,
  margin,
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
  builder,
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
  exitCode = builder
    ? await rehearseBuilderFallback(environment, directory, runBrowser, builder)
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
