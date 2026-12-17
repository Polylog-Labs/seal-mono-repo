import { defineConfig, devices } from "@playwright/test";
const baseURL = process.env.SEAL_TEST_URL || "http://127.0.0.1:5173";
export default defineConfig({
  testDir: "./e2e",
  testMatch: "*.spec.ts",
  testIgnore: ["preview.spec.ts", "apple-*.spec.ts"],
  fullyParallel: false,
  workers: 1,
  timeout: 300_000,
  expect: { timeout: 20_000 },
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    ...(process.env.SEAL_BROWSER_CHANNEL
      ? { channel: process.env.SEAL_BROWSER_CHANNEL }
      : {}),
    actionTimeout: 30_000,
    baseURL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    ...devices["Desktop Chrome"],
    viewport: { width: 1440, height: 1050 },
  },
  webServer: process.env.SEAL_TEST_URL
    ? undefined
    : {
        command: "just dev-fork --port 5173",
        url: "http://127.0.0.1:5173",
        // SEAL_TEST_URL is the explicit opt-in to an existing server.
        reuseExistingServer: false,
        timeout: 3_600_000,
      },
});
