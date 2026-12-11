import { readFileSync } from "node:fs";
import { defineConfig, devices } from "@playwright/test";

/**
 * UI integration: the real app against a local chain, the real contracts and the real Rust
 * relayer. `just full-e2e-test` starts all of it and runs these specs; nothing here
 * starts a server, so the specs can never run against a mocked or a live deployment.
 */
const path = process.env.SEAL_APP_INTEGRATION;
if (!path)
  throw new Error(
    "Run these specs with `just full-e2e-test` (or set SEAL_APP_INTEGRATION to the app-ui.json it prints with --serve).",
  );
const environment = JSON.parse(readFileSync(path, "utf8"));
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(environment.url))
  throw new Error("UI integration runs only against a local environment.");

export default defineConfig({
  testDir: "./e2e-integration",
  testMatch: "*.spec.ts",
  // One chain, one relayer: specs run in order, and each uses its own fresh wallets and accounts.
  fullyParallel: false,
  workers: 1,
  timeout: 900_000,
  expect: { timeout: 30_000 },
  outputDir: `${environment.directory}/results`,
  reporter: [["list"]],
  use: {
    ...devices["Desktop Chrome"],
    baseURL: environment.url,
    actionTimeout: 30_000,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    viewport: { width: 1440, height: 1050 },
  },
});
