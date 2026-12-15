import { expect, test, type Page } from "./fixtures/test";
import { accountCatalog } from "./fixtures/seal-pool";
import {
  serveOfflineRelayer,
  serveSepoliaRpc,
} from "./fixtures/sepolia-network";
import deployed from "../test-support/sepolia-config.json" with { type: "json" };

async function statusServices(page: Page) {
  await page.route(accountCatalog, (route) =>
    route.fulfill({ json: deployed }),
  );
  await serveSepoliaRpc(page);
  await serveOfflineRelayer(page);
  await page.route(`${deployed.relayerUrl}/relay/health`, (route) =>
    route.fulfill({
      json: { ok: true, pool: deployed.pool, solver: { state: "ready" } },
    }),
  );
  const report = {
    checks: [
      {
        name: "ipfs-public",
        ok: true,
        checkedAt: 1,
        latencyMs: 12,
        detail: "HTTP 200",
        fallback: false,
      },
      { name: "app", ok: null, checkedAt: null, detail: "checking" },
      { name: "onion", ok: null, checkedAt: 1, detail: "mirror not enabled" },
    ],
    ipfsCid: "bafyexample",
    history: { through: deployed.rpcPolicy.checkpoint.number, delayed: false },
  };
  await page.route(`${deployed.relayerUrl}/relay/checks`, (route) =>
    route.fulfill({ json: report }),
  );
  return report;
}

test("status distinguishes RPC failover, full outage and primary recovery", async ({
  page,
}) => {
  await statusServices(page);
  let primary = false;
  let fallback = true;
  await page.route(new URL(deployed.rpcUrl).href, (route) =>
    primary ? route.fallback() : route.abort(),
  );
  await page.route(new URL(deployed.rpcFallbacks[0]).href, (route) =>
    fallback ? route.fallback() : route.abort(),
  );
  await page.goto("/?page=status");
  const rpc = page.locator(".status-card").filter({ hasText: "Chain RPC" });
  const overall = page.locator(".status-overall");
  await expect(rpc).toContainText("Fallback RPC");
  await expect(rpc).toContainText(
    `Block ${deployed.rpcPolicy.checkpoint.number + 10}`,
  );
  await expect(overall).toHaveText("Running with warnings");

  fallback = false;
  await page.locator(".status-refresh").click();
  await expect(rpc).toContainText("Unreachable");
  await expect(overall).toHaveText("Service disruption");

  primary = true;
  await page.locator(".status-refresh").click();
  await expect(overall).toHaveText("All systems operational");
  await expect(rpc).not.toContainText("Fallback RPC");
});

test("a fresh block cannot override a mismatched deployment checkpoint", async ({
  page,
}) => {
  await statusServices(page);
  await page.route(accountCatalog, (route) =>
    route.fulfill({
      json: {
        ...deployed,
        rpcPolicy: {
          ...deployed.rpcPolicy,
          checkpoint: {
            ...deployed.rpcPolicy.checkpoint,
            hash: `0x${"ab".repeat(32)}`,
          },
        },
      },
    }),
  );
  await page.goto("/?page=status");
  await expect(page.locator(".status-overall")).toHaveText(
    "Service disruption",
  );
  await expect(
    page.locator(".status-card").filter({ hasText: "Chain RPC" }),
  ).toContainText("Unreachable");
});

test("status respects a custom RPC even if it fails", async ({ page }) => {
  await statusServices(page);
  await page.addInitScript(() => {
    localStorage.setItem(
      "seal:rpc:v1:11155111:network",
      "https://custom-rpc.example/",
    );
  });
  const requests: string[] = [];
  await page.route(
    (url) =>
      [
        deployed.rpcUrl,
        ...deployed.rpcFallbacks,
        "https://custom-rpc.example",
      ].includes(url.origin),
    (route) => {
      requests.push(route.request().url());
      return route.abort();
    },
  );
  await page.goto("/?page=status");
  await expect(page.locator(".status-overall")).toHaveText(
    "Service disruption",
  );
  expect([...new Set(requests)]).toEqual(["https://custom-rpc.example/"]);
});

test("mirror and history warnings stay separate from chain availability", async ({
  page,
}) => {
  const report = await statusServices(page);
  const gateway = report.checks[0];
  gateway.ok = false;
  gateway.detail = "HTTP 429";
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto("/?page=status");
  const mirrors = page.locator(".status-mirrors");
  const overall = page.locator(".status-overall");
  await expect(overall).toHaveText("Running with warnings");
  await expect(mirrors).toContainText("Rate limited (HTTP 429)");
  await expect(
    mirrors.locator("li").filter({ hasText: "app.sealpool.app" }),
  ).toContainText("Checking…");
  await expect(
    mirrors.locator("li").filter({ hasText: "docs.sealpool.app" }),
  ).toContainText("Not configured");
  await expect(
    mirrors.locator("li").filter({ hasText: "Tor onion service" }),
  ).toContainText("Off");
  await expect(mirrors.locator("a")).toHaveCount(0);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
  gateway.ok = true;
  gateway.fallback = true;
  gateway.detail = "HTTP 200";
  await page.locator(".status-refresh").click();
  await expect(mirrors).toContainText("Fallback gateway");
  await expect(overall).toHaveText("Running with warnings");

  gateway.fallback = false;
  report.history.delayed = true;
  await page.locator(".status-refresh").click();
  await expect(page.locator(".status-page")).toContainText("Delayed");
  await expect(mirrors.locator("a")).toHaveAttribute(
    "href",
    "https://bafyexample.ipfs.dweb.link/",
  );
  await expect(overall).toHaveText("Running with warnings");
  report.history.delayed = false;
  await page.locator(".status-refresh").click();
  await expect(overall).toHaveText("All systems operational");
});
