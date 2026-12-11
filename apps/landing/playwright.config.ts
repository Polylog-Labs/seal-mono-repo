import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";
export default defineConfig({
  testDir: "./e2e",
  workers: 1,
  timeout: 30_000,
  use: { baseURL: "http://127.0.0.1:5195", screenshot: "only-on-failure" },
  webServer: [
    {
      command: "npm run dev -- --host 127.0.0.1 --port 5195 --strictPort",
      url: "http://127.0.0.1:5195",
      env: { VITE_APP_URL: "http://127.0.0.1:5196" },
      reuseExistingServer: !process.env.CI,
    },
    {
      command: "npm --prefix ../web run dev -- --port 5196 --strictPort",
      url: "http://127.0.0.1:5196",
      env: {
        VITE_CONFIG_URL: `/@fs${fileURLToPath(new URL("../web/test-support/sepolia-config.json", import.meta.url))}`,
      },
      reuseExistingServer: !process.env.CI,
    },
  ],
});
