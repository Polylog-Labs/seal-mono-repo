import { defineConfig } from "@playwright/test";
import interactions from "./playwright.interactions.config";

// Core account/action flows on ordinary changes. The complete interaction suite
// still runs weekly and on demand; browser security keeps both engines in CI.
export default defineConfig({
  ...interactions,
  testMatch: ["action-card.spec.ts", "position-unlock.spec.ts"],
  maxFailures: 3,
});
