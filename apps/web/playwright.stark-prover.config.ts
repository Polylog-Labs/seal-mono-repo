import { defineConfig, devices } from "@playwright/test";

// The hash-based prover (e2e/stark-prover.spec.ts) under the development server and under
// `vite preview` of a production build, each with the app's own headers. No chain or relayer.
// Needs the SDK build (just build-sdk) for the production build. The `iphone` project runs
// e2e/prover-memory.spec.ts: WebKit on an iPhone profile under iOS's memory limits.
const dev = "http://127.0.0.1:5183";
const preview = "http://127.0.0.1:4183";
const workers =
  "node --experimental-strip-types ../../scripts/build/build-proof-workers.ts";
export default defineConfig({
  testDir: "./e2e",
  outputDir: "test-results-stark-prover",
  fullyParallel: false,
  workers: 1,
  timeout: 600_000,
  expect: { timeout: 60_000 },
  reporter: [["list"]],
  use: {
    ...devices["Desktop Chrome"],
    trace: "retain-on-failure",
  },
  projects: [
    { name: "dev", testMatch: "stark-prover.spec.ts", use: { baseURL: dev } },
    {
      name: "preview",
      testMatch: "stark-prover.spec.ts",
      use: { baseURL: preview },
    },
    {
      name: "iphone",
      testMatch: "prover-memory.spec.ts",
      use: { ...devices["iPhone 15"], baseURL: dev },
    },
  ],
  webServer: [
    // Playwright starts the servers in order. Install the shared worker once, before
    // Vite indexes public/. Replacing it under the running dev server can serve HTML.
    {
      command: `${workers} && npm exec vite -- --host 127.0.0.1 --port 5183 --strictPort`,
      url: dev,
      reuseExistingServer: false,
      timeout: 600_000,
    },
    {
      command:
        "npm exec vite build -- --outDir dist-stark-prover --emptyOutDir && npm exec vite preview -- --outDir dist-stark-prover --host 127.0.0.1 --port 4183 --strictPort",
      url: preview,
      reuseExistingServer: false,
      timeout: 900_000,
    },
  ],
});
