import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";
const port = Number(process.env.SEAL_UI_TEST_PORT || 5191);
export default defineConfig({
  testDir: "./e2e",
  testMatch: [
    "sandbox-ui-parity.spec.ts",
    "action-card.spec.ts",
    "portfolio-pricing.spec.ts",
    "account-file.spec.ts",
    "navigation-performance.spec.ts",
    "initial-page-loading.spec.ts",
    "browser-isolation.spec.ts",
    "ui-performance.spec.ts",
    "state-preview.spec.ts",
    "slippage.spec.ts",
    "account-contacts.spec.ts",
    "account-sync-notice.spec.ts",
    "position-unlock.spec.ts",
    "overview-boot.spec.ts",
    "account-storage.spec.ts",
    "pool-mobile.spec.ts",
    "ui-cache.spec.ts",
    "financial-values.spec.ts",
    "ui-polish.spec.ts",
    "flow-background.spec.ts",
    "network-sandbox.spec.ts",
    "fees.spec.ts",
    "rpc-settings.spec.ts",
    "responsive-layout.spec.ts",
    "planned-features.spec.ts",
    "settings-phone.spec.ts",
  ],
  workers: 1,
  timeout: 60000,
  expect: { timeout: 10000 },
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    viewport: { width: 1440, height: 1000 },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  webServer: {
    command: `npm run dev -- --port ${port} --strictPort`,
    env: {
      SEAL_DISABLE_HMR: "1",
      // Synthetic deployment identity; all test RPC requests are intercepted.
      VITE_CONFIG_URL: `/@fs${fileURLToPath(new URL("./test-support/sepolia-config.json", import.meta.url))}`,
    },
    url: `http://127.0.0.1:${port}`,
    reuseExistingServer: !process.env.CI,
    timeout: 60000,
  },
});
