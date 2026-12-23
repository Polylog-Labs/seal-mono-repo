import { expect, test, type Page } from "./fixtures/test";
import { id, ZeroHash } from "ethers";
import positionMocks from "../test-support/fork-deployment.ts";
import { emptySealPool, installPool, rpcUrl } from "./fixtures/seal-pool";
import { SEAL_POOL } from "@seal-pool/sdk/stark";
import {
  lockedAccount,
  openPage,
  shot,
  unlockAccount,
} from "./fixtures/account-setup";
import { FIXTURE_PASSWORD } from "./fixtures/account-access";

/**
 * The account's privacy (how many notes hide its own, how long since its last deposit, when a
 * withdrawal is hard to link to it) is its own panel directly above Activity, whichever view of
 * Activity is on. The desktop balance takes the full width when there is no side message.
 * SEAL_ACCOUNT_SHOTS=<dir>
 * saves screenshots.
 */

const position = (symbol: string) =>
  positionMocks.walletDeployment.positions.find(
    (p) => p.symbol === symbol && p.mode === "idle",
  )!;
const holdings = [
  { position: position("USDC").id, shares: "1000000000" },
  { position: position("WETH").id, shares: "500000000000000000" },
];
const DEPOSIT_TX = id("test deposit 1");
function depositReceipts(commitments: string[]) {
  return commitments.map((cm, i) => ({
    ...SEAL_POOL.encodeEventLog("Deposit", [
      holdings[i].position,
      cm,
      i,
      holdings[i].shares,
      holdings[i].shares,
      ZeroHash,
    ]),
    transactionHash: id("test deposit " + i),
  }));
}

/** 1,000 USDC and 0.5 WETH, deposited 44 hours ago, priced (WETH at $2,000), unlocked. */
async function openAccount(page: Page) {
  await page.addInitScript(() =>
    localStorage.setItem("seal:price-source:v1", "binance"),
  );
  await page.route("**/api/market?kind=prices", (route) =>
    route.fulfill({
      json: {
        quotes: {
          USDC: { usd: 1, updatedAt: Date.now() },
          WETH: { usd: 2000, updatedAt: Date.now() },
        },
      },
    }),
  );
  await page.route("https://data-api.binance.vision/**", (route) =>
    route.abort(),
  );
  await installPool(page, positionMocks);
  const { commitments } = await page.evaluate(
    async ({ config, holdings, deposits }) => {
      const path = "/e2e/fixtures/multi-asset-account.ts";
      const { multiAssetAccountFixture } = await import(
        /* @vite-ignore */ path
      );
      return multiAssetAccountFixture(config, holdings, deposits);
    },
    {
      config: { ...positionMocks, rpcUrl },
      holdings,
      deposits: [
        { hoursAgo: 24 * 6, txHash: id("an older deposit") },
        { hoursAgo: 44.5, txHash: DEPOSIT_TX },
      ],
    },
  );
  await emptySealPool(
    page,
    positionMocks,
    undefined,
    depositReceipts(commitments),
  );
  await page.reload();
  await unlockAccount(page, FIXTURE_PASSWORD);
  await expect(page.getByTestId("private-balance")).toHaveText(/^\$2,000\.00/);
  await expect(page.getByTestId("balance-sync")).toHaveCount(0);
}

const box = async (page: Page, selector: string) =>
  (await page.locator(selector).first().boundingBox())!;

for (const theme of ["light", "blue"] as const)
  test(`the privacy summary above Activity opens Unshield and keeps Overview focused on the balance (${theme})`, async ({
    page,
  }) => {
    await page.addInitScript(
      (theme) => localStorage.setItem("seal:appearance", theme),
      theme,
    );
    await openAccount(page);

    const top = page.locator(".overview-top");
    const balance = top.locator(".balance-card");
    await expect(balance).toBeVisible();
    await expect(top.locator(".peace-card[data-all-clear]")).toBeHidden();
    await expect(page.locator("main")).not.toContainText("Hidden among");
    expect((await balance.boundingBox())!.width).toBeCloseTo(
      (await top.boundingBox())!.width,
      0,
    );
    await shot(page, "privacy-1-overview");

    await openPage(page, "Activity");
    const summary = page.getByTestId("privacy-summary");
    const panel = page.locator(".account-activity-panel");
    await expect(summary).toBeVisible();
    await expect(summary.getByRole("heading")).toHaveText(
      "Hidden among 2 notes.",
    );
    // 44 hours since the latest of its two deposits, not the first.
    await expect(summary.locator(".privacy-summary-stats")).toHaveText(
      "Since your last deposit44 hours",
    );
    await expect(summary).toContainText(
      "For a withdrawal that’s hard to link to your last deposit, wait for about 20 more notes.",
    );
    await expect(summary).not.toContainText("Notes since your last deposit");
    // Its own panel, directly above Activity's: the same width and edges, a panel's gap between.
    const above = (await summary.boundingBox())!;
    const activity = (await panel.boundingBox())!;
    expect(Math.abs(above.x - activity.x)).toBeLessThan(1);
    expect(Math.abs(above.width - activity.width)).toBeLessThan(1);
    const gap = activity.y - (above.y + above.height);
    expect(gap).toBeGreaterThanOrEqual(12);
    expect(gap).toBeLessThanOrEqual(24);
    expect(await panel.locator('[data-testid="privacy-summary"]').count()).toBe(
      0,
    );
    // Compact: a strip, not a hero.
    expect(above.height).toBeLessThan(170);
    // The same surface and radius as the Activity panel.
    const look = (selector: string) =>
      page
        .locator(selector)
        .first()
        .evaluate((el) => {
          const style = getComputedStyle(el);
          return [
            style.backgroundColor,
            style.borderTopColor,
            style.borderTopLeftRadius,
          ];
        });
    expect(await look('[data-testid="privacy-summary"]')).toEqual(
      await look(".account-activity-panel"),
    );
    // The figure in the Activity tiles' type.
    const type = (selector: string) =>
      page
        .locator(selector)
        .first()
        .evaluate((el) => {
          const style = getComputedStyle(el);
          return [style.fontSize, style.fontWeight];
        });
    expect(await type(".privacy-summary-stats dd")).toEqual(
      await type(".activity-totals-tiles button strong"),
    );
    await shot(page, "privacy-2-activity");

    // Whichever view of Activity is on.
    await panel.getByRole("button", { name: "Pool activity" }).click();
    await expect(summary).toBeVisible();
    await panel.getByRole("button", { name: "My activity" }).click();

    // Phone: it stacks above the list (headline, guidance, the figure, the link), no seal.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(summary).toBeVisible();
    const [title, guidance, stat, link] = await Promise.all(
      [
        "#privacy-summary-title",
        ".privacy-summary-guidance",
        ".privacy-summary-stats",
        ".privacy-summary-link",
      ].map((selector) => box(page, selector)),
    );
    expect(guidance.y).toBeGreaterThanOrEqual(title.y + title.height - 1);
    expect(stat.y).toBeGreaterThanOrEqual(guidance.y + guidance.height - 1);
    expect(link.y).toBeGreaterThanOrEqual(stat.y + stat.height - 1);
    await expect(summary.locator(".privacy-summary-art")).toBeHidden();
    const phone = (await summary.boundingBox())!;
    expect(phone.x).toBeGreaterThanOrEqual(0);
    expect(phone.x + phone.width).toBeLessThanOrEqual(390);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    expect(phone.y + phone.height).toBeLessThanOrEqual(
      (await panel.boundingBox())!.y,
    );
    await shot(page, "privacy-3-activity-phone");

    // The link opens the Shield page's withdrawal privacy.
    await summary.getByRole("button", { name: "Withdrawal privacy" }).click();
    await expect(summary).toHaveCount(0);
    await expect(page.getByRole("tab", { name: "Unshield" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(
      page.getByRole("region", { name: "Withdrawal privacy" }),
    ).toBeVisible();

    // The phone also keeps the all-clear out of the way.
    await openPage(page, "Overview");
    await expect(balance).toBeVisible();
    await expect(top.locator(".peace-card[data-all-clear]")).toBeHidden();
    const phoneBalance = await box(page, ".overview-top .balance-card");
    expect(phoneBalance.x + phoneBalance.width).toBeLessThanOrEqual(390);
    await shot(page, "privacy-4-overview-phone");
  });

test("a locked account's card shows the locked seal", async ({ page }) => {
  await installPool(page, positionMocks);
  await page.evaluate(
    async ({ config, holdings }) => {
      const path = "/e2e/fixtures/multi-asset-account.ts";
      const { multiAssetAccountFixture } = await import(
        /* @vite-ignore */ path
      );
      return multiAssetAccountFixture(config, holdings);
    },
    {
      config: { ...positionMocks, rpcUrl },
      holdings: [{ position: position("USDC").id, shares: "1000000000" }],
    },
  );
  await page.reload();
  const card = lockedAccount(page);
  await expect(
    card.getByRole("heading", { name: "Welcome back" }),
  ).toBeVisible();
  const seal = card.locator("img.locked-account-seal");
  await expect(seal).toHaveAttribute("src", /seal-privacy/);
  await expect(seal).toBeVisible();
  await shot(page, "privacy-5-overview-locked");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(card).toBeVisible();
  await shot(page, "privacy-6-overview-locked-phone");
});

test("with no deposits yet, the summary says so", async ({ page }) => {
  await page.route("**/api/market?kind=prices", (route) =>
    route.fulfill({
      json: { quotes: { USDC: { usd: 1, updatedAt: Date.now() } } },
    }),
  );
  await page.route("https://data-api.binance.vision/**", (route) =>
    route.abort(),
  );
  await installPool(page, positionMocks);
  const { commitments } = await page.evaluate(
    async ({ config, holdings }) => {
      const path = "/e2e/fixtures/multi-asset-account.ts";
      const { multiAssetAccountFixture } = await import(
        /* @vite-ignore */ path
      );
      return multiAssetAccountFixture(config, holdings);
    },
    {
      config: { ...positionMocks, rpcUrl },
      holdings: [{ position: position("USDC").id, shares: "1000000000" }],
    },
  );
  await emptySealPool(
    page,
    positionMocks,
    undefined,
    depositReceipts(commitments),
  );
  await page.reload();
  await unlockAccount(page, FIXTURE_PASSWORD);
  await openPage(page, "Activity");
  const summary = page.getByTestId("privacy-summary");
  await expect(summary.locator(".privacy-summary-stats")).toHaveText(
    "Since your last depositNo deposits yet",
  );
  await expect(summary.getByRole("heading")).toHaveText("Hidden among 1 note.");
});
