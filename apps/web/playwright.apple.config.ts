import { defineConfig, devices } from "@playwright/test";
import { fileURLToPath } from "node:url";

const port = Number(process.env.SEAL_APPLE_TEST_PORT || 5310);
const hosts = ["web", "app"].map((shell, index) => {
  const at = port + index;
  return {
    command: `npm run dev -- --port ${at} --strictPort`,
    url: `http://127.0.0.1:${at}`,
    timeout: 60_000,
    env: {
      SEAL_APPLE_TEST: "1",
      SEAL_DISABLE_HMR: "1",
      VITE_SHELL: shell,
      VITE_CONFIG_URL: `/@fs${fileURLToPath(new URL("./test-support/sepolia-config.json", import.meta.url))}`,
    },
  };
});

export default defineConfig({
  testDir: "./e2e",
  testMatch: ["apple-*.spec.ts", "network-switch.spec.ts"],
  workers: 1,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  use: { screenshot: "only-on-failure", trace: "retain-on-failure" },
  webServer: hosts,
  projects: [
    {
      name: "Safari",
      grepInvert: /@mac|@app|@ios/,
      use: { ...devices["iPhone 15"], baseURL: hosts[0].url },
    },
    {
      name: "iPhone",
      grepInvert: /@mac/,
      use: { ...devices["iPhone 15"], baseURL: hosts[1].url },
    },
    {
      name: "macOS",
      grepInvert: /@phone|@ios/,
      use: {
        ...devices["Desktop Safari"],
        viewport: { width: 1280, height: 860 },
        baseURL: hosts[1].url,
      },
    },
  ],
});
