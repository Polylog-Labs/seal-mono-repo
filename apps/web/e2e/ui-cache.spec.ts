import { expect, test, type Page } from "./fixtures/test";

const balance = async (page: Page, kind = "private") =>
  Number(
    (await page.getByTestId(`${kind}-balance`).innerText()).replace(
      /[^\d.]/g,
      "",
    ),
  );
const nav = (page: Page, name: string) =>
  page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("button", { name, exact: true })
    .click();

test.beforeEach(async ({ page }) => {
  await page.clock.install();
  await page.route("**/api/market?kind=rates*", (route) =>
    route.fulfill({
      json: {
        rates: ["USDC", "USDT", "WETH", "WBTC", "wstETH"].map((symbol) => ({
          symbol,
          apr: 0.045,
          fetchedAt: Date.now(),
        })),
      },
    }),
  );
});

test("sandbox earnings survive navigation and reload, with explicit reset and empty-account behavior", async ({
  page,
}) => {
  await page.goto("/sandbox");
  await expect(page.getByTestId("private-balance")).toBeVisible();
  await page.clock.runFor(20_000);
  const earned = await balance(page);
  expect(earned).toBeGreaterThan(31415.926535);
  await nav(page, "Activity");
  await page.clock.runFor(2000);
  await nav(page, "Overview");
  await expect.poll(() => balance(page)).toBeGreaterThanOrEqual(earned);
  await page.reload();
  await expect.poll(() => balance(page)).toBeGreaterThanOrEqual(earned);
  const reloaded = await balance(page);
  await page.clock.runFor(2000);
  // The rates HTTP response and React commit aren't controlled by the fake clock.
  // The saved figure stays fixed until both the timer and the read have settled.
  await expect(page.getByTestId("balance-sync")).toHaveCount(0);
  await page.clock.runFor(1000);
  expect(await balance(page)).toBeGreaterThan(reloaded);
  // Reset demo and Start empty are in Settings.
  const settings = async (row: string, button: string) => {
    await page
      .getByRole("button", { name: "Settings", exact: true })
      .first()
      .click();
    await page
      .locator(".setting-row", { hasText: row })
      .getByRole("button", { name: button, exact: true })
      .click();
    await nav(page, "Overview");
  };
  await settings("Reset demo", "Reset");
  await expect.poll(() => balance(page)).toBeLessThan(earned);
  await settings("Start fresh", "Start empty");
  await expect(page.getByTestId("private-balance")).toHaveText("$0.00000000");
  await expect(page.getByTestId("private-balance-tail-skeleton")).toHaveCount(
    0,
  );
  await page.clock.runFor(3000);
  expect(await balance(page)).toBe(0);
});

test("pool earnings survive pane changes", async ({ page }, testInfo) => {
  await page.goto("/sandbox#pool");
  await expect(page.getByTestId("pool-balance")).toBeVisible();
  await page.clock.runFor(20_000);
  const earned = await balance(page, "pool");
  await nav(page, "Overview");
  await page.clock.runFor(2000);
  await nav(page, "Pool");
  await expect.poll(() => balance(page, "pool")).toBeGreaterThanOrEqual(earned);
  await page
    .locator(".pool-assets")
    .screenshot({ path: testInfo.outputPath("pool-assets-desktop.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  await page
    .locator(".pool-assets")
    .screenshot({ path: testInfo.outputPath("pool-assets-mobile.png") });
});

test("the pool's visible dollars and cents increase, not just its trailing digits", async ({
  page,
}) => {
  await page.goto("/sandbox#pool");
  const amount = page.getByTestId("pool-balance");
  await expect(amount).toBeVisible();
  const first = Number((await amount.innerText()).replace(/[^\d.]/g, ""));
  await page.clock.runFor(3_000);
  const next = Number((await amount.innerText()).replace(/[^\d.]/g, ""));
  expect(next).toBeGreaterThan(first);
  for (const width of [974, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const fits = await amount.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const text = range.getBoundingClientRect();
      const card = element.closest(".balance-card")!.getBoundingClientRect();
      return text.right <= card.right - 8;
    });
    expect(fits).toBe(true);
  }
});

test("blocked storage still permits navigation without losing simulated earnings", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Storage.prototype.getItem = () => {
      throw new Error("blocked");
    };
    Storage.prototype.setItem = () => {
      throw new Error("blocked");
    };
  });
  await page.goto("/sandbox");
  await expect(page.getByTestId("private-balance")).toBeVisible();
  await page.clock.runFor(5000);
  const earned = await balance(page);
  await nav(page, "Activity");
  await nav(page, "Overview");
  await expect.poll(() => balance(page)).toBeGreaterThanOrEqual(earned);
});
