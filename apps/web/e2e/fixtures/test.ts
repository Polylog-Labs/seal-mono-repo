import { expect, test as base, type BrowserContext } from "@playwright/test";
import deployed from "../../test-support/sepolia-config.json" with { type: "json" };

export * from "@playwright/test";

/**
 * SEAL's hosted services: the relayer the test configs name, the app, its docs and the landing.
 * No spec may reach them: a stray request stores an account's backup on the hosted relayer or
 * sends it reads. `emptySealPool` (and so `installPool`) answers the configured relayer with 404
 * for the whole context; a spec that wants the relayer routes it on the page, and page routes
 * come before context routes, so they win.
 */
export const HOSTED_SEAL_ORIGINS = [
  new URL(deployed.relayerUrl).origin,
  "https://app.sealpool.app",
  "https://docs.sealpool.app",
  "https://sealpool.app",
] as const;

/**
 * The last resort for a hosted SEAL origin in `context`: answered with 404 so the test runs as
 * it would offline, and recorded so the test fails. Registered first, it runs only when no other
 * route takes the request.
 */
async function guard(context: BrowserContext, offenders: string[]) {
  for (const origin of HOSTED_SEAL_ORIGINS)
    await context.route(`${origin}/**`, (route) => {
      offenders.push(`${route.request().method()} ${route.request().url()}`);
      return route.fulfill({ status: 404, json: { error: "hosted_service" } });
    });
}

/**
 * Every spec's `test`: Playwright's, failing any test that sent a request to a hosted SEAL service,
 * in its own context or in one it opened. `SEAL_POSITION_UNLOCK_LIVE=1` runs against live Sepolia
 * on purpose and is left alone.
 */
export const test = base.extend<{ hostedSealGuard: void }>({
  hostedSealGuard: [
    async ({ browser, context }, use) => {
      if (process.env.SEAL_POSITION_UNLOCK_LIVE === "1") return use();
      const offenders: string[] = [];
      await guard(context, offenders);
      const newContext = browser.newContext;
      browser.newContext = async (...options) => {
        const opened = await newContext.apply(browser, options);
        await guard(opened, offenders);
        return opened;
      };
      try {
        await use();
      } finally {
        browser.newContext = newContext;
      }
      expect(offenders, "requests to hosted SEAL services").toEqual([]);
    },
    { auto: true },
  ],
});
