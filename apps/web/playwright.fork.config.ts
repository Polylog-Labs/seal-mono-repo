import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig, devices } from "@playwright/test";

/**
 * The hash-based app's core flows in the real UI against a running `just dev-fork --maker off`:
 * the Anvil mainnet fork, the deployed SealPool, and the web app on Vite.
 * Nothing here starts a server. The specs share `e2e-integration/fixtures` with `just full-e2e-test`,
 * so this writes their environment file from the fork's `stack.json` and `config.json`.
 *
 *   just dev-fork --maker off            (in another terminal)
 *   npx playwright test --config playwright.fork.config.ts
 *
 * `SEAL_FORK_DIRECTORY` names another fork directory (default `.local/position-fork`).
 */
const directory = resolve(
  process.env.SEAL_FORK_DIRECTORY ??
    resolve(import.meta.dirname, "../../.local/position-fork"),
);
const stackFile = resolve(directory, "stack.json");
if (!existsSync(stackFile))
  throw new Error(
    `No running fork at ${directory}: start \`just dev-fork --maker off\` first.`,
  );
const stack = JSON.parse(readFileSync(stackFile, "utf8"));
const config = JSON.parse(
  readFileSync(resolve(directory, "config.json"), "utf8"),
);
if (!stack.webUrl) throw new Error("The fork runs without the web app.");
const url = String(stack.webUrl).replace(/\/$/, "");
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url))
  throw new Error("The fork specs run only against a local web app.");
if (!config.sealPool) throw new Error("This fork has no hash-based pool.");
const environment = resolve(directory, "app-ui-fork.json");
writeFileSync(
  environment,
  JSON.stringify(
    {
      url,
      rpcUrl: stack.rpcUrl,
      relayerUrl: stack.relayerUrl,
      executor: "0x0000000000000000000000000000000000000000",
      reserve: "0x0000000000000000000000000000000000000000",
      directory,
      routeSolver: config.sealPool.routeSolver,
      maker: stack.maker,
      forkBlock: stack.forkBlock,
      config,
    },
    null,
    2,
  ),
);
process.env.SEAL_APP_INTEGRATION = environment;

export default defineConfig({
  testDir: "./e2e-integration",
  testMatch: ["hash-based-*.spec.ts", "rfq.spec.ts"],
  fullyParallel: false,
  workers: 1,
  timeout: 1_800_000,
  expect: { timeout: 60_000 },
  outputDir: resolve(directory, "results"),
  reporter: [["list"]],
  use: {
    ...devices["Desktop Chrome"],
    baseURL: url,
    actionTimeout: 60_000,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    viewport: { width: 1440, height: 1050 },
  },
});
