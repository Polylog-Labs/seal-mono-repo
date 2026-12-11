import { expect, test } from "./fixtures/test";
import mock from "../test-support/fork-deployment.ts";
import { createAccount, unlockAccount } from "./fixtures/account-setup";
import { installPool, rpcUrl } from "./fixtures/seal-pool";
import { fundedSealPool } from "./fixtures/funded-pool";

/** `FIXTURE_PASSWORD` of fixtures/account-access.ts, which runs in the page. */
const FIXTURE_PASSWORD = "fixture passphrase with seven plain words";

test("an open account syncs by itself about every block while the page is in view", async ({
  page,
}) => {
  await page.clock.install();
  await installPool(page, mock);
  await createAccount(page);
  const status = page.locator(".balance-card .earning-status .status-dot");
  await expect(status).toBeVisible();
  await expect(status).not.toHaveClass(/idle/);
  // Every wallet sync reads the pool's logs after its kept history: at this
  // shallow mock head, every block since the deployment.
  const pool = mock.pool.toLowerCase();
  let checks = 0;
  page.on("request", (request) => {
    if (request.url() !== rpcUrl) return;
    for (const rpc of [request.postDataJSON()].flat())
      if (
        rpc.method === "eth_getLogs" &&
        rpc.params[0]?.address?.toLowerCase() === pool
      )
        checks++;
  });
  await page.clock.fastForward(16_000);
  await expect.poll(() => checks).toBeGreaterThan(0);
});

test("while an account syncs, a pulsing dot under the balance says so, and a steady one once it has", async ({
  page,
}) => {
  const usdc = mock.walletDeployment.positions.find(
    (p) => p.symbol === "USDC" && p.mode === "idle",
  )!;
  await page.route("**/api/market?kind=prices", (route) =>
    route.fulfill({
      json: { quotes: { USDC: { usd: 1, updatedAt: Date.now() } } },
    }),
  );
  await page.route("https://data-api.binance.vision/**", (route) =>
    route.abort(),
  );
  await installPool(page, mock);
  // 25 USDC of shares in one saved note.
  const commitment = await page.evaluate(
    async ({ config, position }) => {
      const path = "/e2e/fixtures/funded-account.ts";
      const { fundedAccountFixture } = await import(/* @vite-ignore */ path);
      return fundedAccountFixture(config, position, "25000000");
    },
    { config: { ...mock, rpcUrl }, position: usdc.id },
  );
  const chain = await fundedSealPool(page, mock, BigInt(commitment));
  const badge = page.getByTestId("balance-sync");
  const dot = badge.locator(".sync-dot");
  const pulse = () => dot.evaluate((el) => getComputedStyle(el).animationName);
  // The first sync, with nothing saved to show yet: the badge sits under the loading balance.
  chain.hold();
  await page.reload();
  await unlockAccount(page, FIXTURE_PASSWORD);
  await expect(page.getByTestId("private-balance-skeleton")).toBeVisible();
  await expect(badge).toHaveText("Syncing");
  await expect(badge).toHaveAttribute("role", "status");
  expect(await pulse()).toBe("sync-pulse");
  // The status card says it too, in readable type, with the same dot.
  const welcome = page.locator(".welcome-syncing");
  await expect(welcome).toHaveText("Syncing balances…");
  await expect(welcome.locator(".sync-dot")).toBeVisible();
  chain.release();
  await expect(page.getByTestId("private-balance")).toHaveText(/^\$25\.00/);
  await expect(badge).toHaveCount(0);

  // Next visit: a reload keeps the account open, the saved balance shows at once, and the badge
  // under it pulses until the sync ends.
  chain.hold();
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Unlock account", exact: true }),
  ).toHaveCount(0);
  const balance = page.getByTestId("private-balance");
  await expect(balance).toHaveText(/^\$25\.00/);
  await expect(badge).toHaveText("Syncing");
  expect(await pulse()).toBe("sync-pulse");
  expect(
    await dot.evaluate((el) => getComputedStyle(el).animationPlayState),
  ).toBe("running");
  // Readable: no smaller than the card's other text, on the balance's own row.
  expect(
    parseFloat(await badge.evaluate((el) => getComputedStyle(el).fontSize)),
  ).toBeGreaterThanOrEqual(13);
  const figure = (await balance.boundingBox())!;
  // Under the balance, lined up with its left edge.
  const under = (await badge.boundingBox())!;
  expect(under.y).toBeGreaterThanOrEqual(figure.y + figure.height - 1);
  expect(Math.abs(under.x - figure.x)).toBeLessThan(4);
  // And clear of the status line under it.
  const statusLine = (await page
    .locator(".balance-card .earning-status")
    .boundingBox())!;
  expect(statusLine.y).toBeGreaterThanOrEqual(under.y + under.height + 8);
  // While it syncs, the status line has no dot of its own; it names the saved figures.
  const status = page.locator(".balance-card .earning-status");
  await expect(status.locator(".status-dot")).toHaveCount(0);
  await expect(status).toContainText("Saved balance");
  // Without motion the dot stays, steady.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(dot).toBeVisible();
  expect(await pulse()).toBe("none");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  expect(await pulse()).toBe("sync-pulse");

  chain.release();
  // Synced: no badge, and a steady, coloured dot in the status line.
  await expect(badge).toHaveCount(0);
  await expect(status).toContainText("Private balance");
  const steady = status.locator(".status-dot");
  await expect(steady).toBeVisible();
  await expect(steady).not.toHaveClass(/idle/);
  const style = await steady.evaluate((el) => {
    const { animationName, backgroundColor } = getComputedStyle(el);
    return { animationName, backgroundColor };
  });
  expect(style.animationName).toBe("none");
  // Green, and painted: the status page's own dots once left it without a colour.
  expect(style.backgroundColor).toBe("rgb(40, 188, 155)");
});

test("the top bar works while an account opens in this tab, and its highlight follows the page", async ({
  page,
  context,
}) => {
  // The first tab never answers the handoff (as a frozen tab), so the second tab's "Open in this
  // tab" waits out its timeout: a long stretch in which the account is opening there.
  await page.addInitScript(() => {
    const Channel = window.BroadcastChannel;
    window.BroadcastChannel = class extends Channel {
      constructor(name: string) {
        super(
          name === "seal:account-handoff" ? `muted:${Math.random()}` : name,
        );
      }
    };
  });
  await installPool(page, mock);
  await createAccount(page);
  // A second tab takes the account over ("Open in this tab") and picks a page at once.
  const next = await context.newPage();
  await installPool(next, mock);
  const other = next.getByRole("dialog", {
    name: "Account open in another tab",
  });
  await expect(other).toBeVisible();
  await other.getByRole("button", { name: "Open in this tab" }).click();
  const tabs = next.getByRole("navigation", { name: "Main navigation" });
  const swap = tabs.getByRole("button", { name: "Swap", exact: true });
  const overview = tabs.getByRole("button", { name: "Overview", exact: true });
  await swap.click();
  // The page itself opens, not only its tab.
  await expect(next.locator(".swap-page-ticket")).toBeVisible();
  await expect(swap).toHaveAttribute("aria-current", "page");
  await expect(overview).not.toHaveAttribute("aria-current", "page");
  // And back again: a tab that lit up always opens.
  await overview.click();
  await expect(next.locator(".swap-page-ticket")).toHaveCount(0);
  await expect(overview).toHaveAttribute("aria-current", "page");
  await expect(other).toHaveCount(0);
});
