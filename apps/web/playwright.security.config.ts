import { defineConfig, devices } from "@playwright/test";
import interactions from "./playwright.interactions.config";

// No proofs, public RPCs or wallet extensions: these fixtures exercise native
// browser isolation and encrypted device-key persistence on both engines.
export default defineConfig({
  ...interactions,
  testMatch: ["browser-isolation.spec.ts"],
  outputDir: "test-results-security",
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "webkit", use: { ...devices["iPhone 13"] } },
  ],
});
