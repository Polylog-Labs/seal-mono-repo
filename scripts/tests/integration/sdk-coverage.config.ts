import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

// The standalone Anvil scripts import the built package. Run their assertions
// against the same TS modules as the unit tests so coverage counts each file once.
const src = "seal-pool/packages/sdk/src";

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^@seal-pool\/sdk\/stark$/,
        replacement: resolve(src, "stark/index.ts"),
      },
      { find: /^@seal-pool\/sdk$/, replacement: resolve(src, "index.ts") },
    ],
  },
  test: {
    include: [
      src + "/**/*.test.ts",
      "seal-pool/packages/sdk/test/**/*.test.ts",
      "scripts/tests/integration/sdk-coverage.test.ts",
    ],
    maxWorkers: 1,
    testTimeout: 30_000,
    coverage: {
      enabled: true,
      provider: "istanbul",
      include: [src + "/**/*.ts"],
      exclude: ["**/*.test.ts", "**/*.d.ts"],
      reporter: ["text-summary", "json-summary", "html"],
      reportsDirectory: ".local/coverage/sdk-fork",
    },
  },
});
