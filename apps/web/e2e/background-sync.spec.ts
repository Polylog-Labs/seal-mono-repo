import { expect, test, type Page } from "./fixtures/test";
import { id, toBeHex } from "ethers";
import relayInfo from "../../../scripts/tests/fixtures/relayer-wire/hash-based/info.json" with { type: "json" };
import mock from "../test-support/fork-deployment.ts";
import {
  createAccount,
  lockedAccount,
  unlockAccount,
} from "./fixtures/account-setup";
import { installPool, rpcUrl } from "./fixtures/seal-pool";
import { fundedSealPool } from "./fixtures/funded-pool";

/** `FIXTURE_PASSWORD` of fixtures/account-access.ts, which runs in the page. */
const FIXTURE_PASSWORD = "fixture passphrase with seven plain words";

test("an older relayer falls back to checking the pool counter each block", async ({
  page,
}) => {
  await page.clock.install();
  let leaves = 0;
  let reads = 0;
  await installPool(page, mock, undefined, (q) => {
    if (
      q.method === "eth_call" &&
      q.params[0].data === id("nextIndex()").slice(0, 10)
    ) {
      reads++;
      return toBeHex(leaves, 32);
    }
  });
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
  await expect.poll(() => reads).toBeGreaterThan(0);
  expect(checks).toBe(0);
  leaves++;
  await page.clock.fastForward(16_000);
  await expect.poll(() => checks).toBeGreaterThan(0);
});

test("a new relayer count wakes an idle account without polling its RPC for logs", async ({
  page,
}) => {
  await page.clock.install();
  const firstTip = Math.floor(Date.now() / 1000) + 5;
  let leaves = 0;
  let reports = 0;
  await page.route(`${mock.relayerUrl}/relay/info`, async (route) => {
    const timestamp = await page.evaluate(() => Math.floor(Date.now() / 1000));
    const tip = {
      block: mock.sealPool!.deploymentBlock + 3,
      timestamp: Math.max(firstTip, timestamp - 1),
      leaves,
    };
    await route.fulfill({
      json: {
        ...relayInfo.body,
        chainId: String(mock.chainId),
        pool: mock.pool,
        submissionKey: mock.relayerSubmissionKey,
        history: { fromBlock: mock.sealPool!.deploymentBlock, tip },
      },
    });
    reports++;
  });
  let reads = 0;
  let scans = 0;
  await installPool(page, mock, undefined, (q) => {
    if (
      q.method === "eth_call" &&
      q.params[0].data === id("nextIndex()").slice(0, 10)
    )
      reads++;
    if (
      q.method === "eth_getLogs" &&
      !q.params[0].topics &&
      q.params[0].address.toLowerCase() === mock.pool.toLowerCase()
    )
      scans++;
  });
  await createAccount(page);
  await expect(page.locator(".balance-card .earning-status")).toContainText(
    "Private balance",
  );
  const before = reports;
  expect(scans).toBeGreaterThan(0);
  scans = reads = 0;
  // Keep the count unchanged until both timers have run in either order.
  await page.clock.fastForward(16_000);
  await expect.poll(() => reports).toBeGreaterThan(before);
  // Deliver the response to React and flush the RPC transport's batch timer
  // before advancing the next 15 seconds in a single jump.
  await page.clock.runFor(200);
  expect(scans).toBe(0);
  expect(reads).toBe(0);
  leaves = 3;
  const previous = reports;
  await page.clock.fastForward(16_000);
  await expect.poll(() => reports).toBeGreaterThan(previous);
  await page.clock.runFor(200);
  // The account timer might have run just before the new report arrived.
  if (!scans) await page.clock.fastForward(16_000);
  await expect.poll(() => scans).toBeGreaterThan(0);
  expect(reads).toBe(0);
});

async function installFundedAccount(page: Page) {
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
  return fundedSealPool(page, mock, BigInt(commitment));
}

test("while an account syncs, turning arrows by the balance say so, and a steady dot once it has", async ({
  page,
}) => {
  const chain = await installFundedAccount(page);
  const badge = page.getByTestId("balance-sync");
  const arrows = badge.locator(".rate-refreshing");
  const turning = () =>
    arrows.evaluate((el) => getComputedStyle(el).animationName);
  // The first sync, with nothing saved to show yet: the badge sits under the loading balance.
  chain.hold();
  await page.reload();
  await unlockAccount(page, FIXTURE_PASSWORD);
  await expect(page.getByTestId("private-balance-skeleton")).toBeVisible();
  await expect(badge).toHaveText("Syncing");
  await expect(badge).toHaveAttribute("role", "status");
  expect(await turning()).toBe("spin");
  // The balance is the only sync indicator. The assets stay in place underneath.
  await expect(page.locator(".welcome-syncing")).toHaveCount(0);
  await expect(page.locator(".assets-panel")).toBeVisible();
  chain.release();
  await expect(page.getByTestId("private-balance")).toHaveText(/^\$25\.00/);
  await expect(badge).toHaveCount(0);

  // Next visit: a reload keeps the account open, the saved balance shows at once, and the badge
  // on it turns until the sync ends.
  chain.hold();
  await page.reload();
  await expect(lockedAccount(page)).toHaveCount(0);
  const balance = page.getByTestId("private-balance");
  await expect(balance).toHaveText(/^\$25\.00/);
  await expect(badge).toHaveText("Syncing");
  expect(await turning()).toBe("spin");
  expect(
    await arrows.evaluate((el) => getComputedStyle(el).animationPlayState),
  ).toBe("running");
  // Readable at the card's text size, aligned to the right of the label.
  expect(
    parseFloat(await badge.evaluate((el) => getComputedStyle(el).fontSize)),
  ).toBeGreaterThanOrEqual(13);
  const figure = (await balance.boundingBox())!;
  const row = (await page
    .locator(".balance-card .balance-figure")
    .boundingBox())!;
  const indicator = (await badge.boundingBox())!;
  expect(
    Math.abs(indicator.x + indicator.width - row.x - row.width),
  ).toBeLessThan(1);
  expect(indicator.y).toBeLessThan(figure.y);
  // The status line stays below the figure.
  const statusLine = (await page
    .locator(".balance-card .earning-status")
    .boundingBox())!;
  expect(statusLine.y).toBeGreaterThanOrEqual(figure.y + figure.height);
  // While it syncs, the status line has no dot of its own; it names the saved figures.
  const status = page.locator(".balance-card .earning-status");
  await expect(status.locator(".status-dot")).toHaveCount(0);
  await expect(status).toContainText("Saved balance");
  // Without motion the arrows stay, still.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(arrows).toBeVisible();
  expect(await turning()).toBe("none");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  expect(await turning()).toBe("spin");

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

for (const retry of ["manual", "background"]) {
  test(`a ${retry} sync replaces the saved balance and clears its old RPC warning`, async ({
    page,
  }) => {
    await page.clock.install();
    await installFundedAccount(page);
    await page.reload();
    await unlockAccount(page, FIXTURE_PASSWORD);
    const balance = page.getByTestId("private-balance");
    const status = page.locator(".balance-card .earning-status");
    await expect(balance).toHaveText(/^\$25\.00/);
    await expect(status).toContainText("Private balance");

    let offline = true;
    await page.route(rpcUrl, (route) => {
      const requests = [route.request().postDataJSON()].flat();
      if (offline && requests.some((q) => q.method === "eth_getLogs"))
        return route.abort("timedout");
      return route.fallback();
    });
    await page.reload();
    await expect(status).toContainText("Saved balance");
    const warning = page.getByText(/RPCs are currently unavailable/i);
    await expect(warning).toBeVisible();
    await expect(page.getByTestId("balance-sync")).toHaveCount(0);
    await expect(balance).toHaveText(/^\$25\.00/);
    offline = false;
    if (retry === "manual")
      await page
        .getByRole("button", { name: "Refresh balances", exact: true })
        .click();
    else await page.clock.fastForward(16_000);
    await expect(status).toContainText("Private balance");
    await expect(warning).toHaveCount(0);
  });
}

test("a balance refresh leaves a separate wallet timeout visible", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "ethereum", {
      value: {
        isMetaMask: true,
        async request({ method }: { method: string }) {
          if (method === "eth_accounts") return [];
          if (method === "eth_chainId") return "0xaa36a7";
          throw new Error("RPC connection timed out");
        },
        on() {},
        removeListener() {},
      },
    });
  });
  await installPool(page, mock);
  await createAccount(page);
  await page
    .getByRole("banner")
    .getByRole("button", { name: "Connect wallet" })
    .click();
  const warning = page.getByText(/RPCs are currently unavailable/i);
  await expect(warning).toBeVisible();
  const refresh = page.getByRole("button", { name: "Refresh balances" });
  const logs = page.waitForResponse(
    (response) =>
      response.url() === rpcUrl &&
      [response.request().postDataJSON()]
        .flat()
        .some((q) => q.method === "eth_getLogs"),
  );
  await refresh.click();
  await logs;
  await expect(refresh).toBeEnabled();
  await expect(warning).toBeVisible();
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

test("a failed wallet open recovers on reconnect, before a wallet exists", async ({
  page,
}) => {
  await installFundedAccount(page);
  // Fail only the first wallet open. The unlocked account and its data remain available.
  await page.route("**/src/seal-wallet.ts", (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: `
        export * from "./seal-wallet.ts?original";
        import { createSealAccount as open } from "./seal-wallet.ts?original";
        let first = true;
        export function createSealAccount(...args) {
          if (first) {
            first = false;
            throw new Error("Network request failed");
          }
          return open(...args);
        }
      `,
    }),
  );
  await page.reload();
  await unlockAccount(page, FIXTURE_PASSWORD);
  const balance = page.getByTestId("private-balance");
  await expect(balance).toHaveText("Balance unavailable");
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(balance).toHaveText(/^\$25\.00/);
  await expect(page.locator(".balance-card .earning-status")).toContainText(
    "Private balance",
  );
});
