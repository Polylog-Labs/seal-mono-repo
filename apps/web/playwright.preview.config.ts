import { defineConfig, devices } from "@playwright/test";
const hostedURL = "http://127.0.0.1:4173";
// Only serves the isolated build:e2e output. No chain or relayer is started.
export default defineConfig({
  metadata: { hostedURL },
  testDir: "./e2e",
  testMatch: [
    "preview.spec.ts",
    "entry-default.spec.ts",
    "slippage.spec.ts",
    "landing.spec.ts",
    "network-sandbox.spec.ts",
    "fees.spec.ts",
    "sandbox-payments.spec.ts",
  ],
  outputDir: "test-results-preview",
  workers: 2,
  timeout: 240000,
  expect: { timeout: 60000 },
  use: {
    baseURL: hostedURL,
    actionTimeout: 15000,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "desktop",
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 1440, height: 1050 },
      },
    },
    {
      name: "iphone",
      use: { ...devices["iPhone 13"], defaultBrowserType: "webkit" },
    },
    {
      name: "android",
      use: { ...devices["Pixel 7"], viewport: { width: 360, height: 800 } },
    },
  ],
  webServer: [
    {
      command:
        "npm exec vite preview -- --outDir dist-e2e --host 127.0.0.1 --port 4173 --strictPort",
      url: hostedURL,
      reuseExistingServer: false,
    },
    {
      command:
        "npm exec vite preview -- ../landing --host 127.0.0.1 --port 4175 --strictPort",
      url: "http://127.0.0.1:4175",
      reuseExistingServer: false,
    },
  ],
});
