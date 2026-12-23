import { expect, test, type Page } from "./fixtures/test";

async function open(page: Page, query = "") {
  await page.route("**/api/market?kind=staking", (route) =>
    route.fulfill({
      json: { staking: { apr: 0.0231, reportedAt: Date.now() } },
    }),
  );
  await page.goto("/e2e/fixtures/margin.html?" + query);
  await expect(page.locator(".margin-ticket")).toBeVisible();
}
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
const height = (page: Page) =>
  page
    .locator(".margin-ticket")
    .evaluate((element) => element.getBoundingClientRect().height);

test("only Settings enables each trading page and persists the selection", async ({
  page,
}) => {
  await page.goto("/sandbox?network=ethereum#settings");
  const setting = (name: string) =>
    page.getByRole("switch", { name, exact: true });
  const nav = (name: string) =>
    page.getByRole("navigation").getByRole("button", { name, exact: true });
  for (const name of ["Margin", "Looped yield"]) {
    await expect(setting(name)).not.toBeChecked();
    await expect(nav(name)).toHaveCount(0);
  }
  await setting("Margin").click();
  await expect(nav("Margin")).toBeVisible();
  await expect(nav("Looped yield")).toHaveCount(0);
  await expect(setting("Candlestick charts")).not.toBeChecked();
  await setting("Looped yield").click();
  await page.reload();
  await expect(setting("Looped yield")).toBeChecked();
  await expect(nav("Looped yield")).toBeVisible();
  await setting("Margin").click();
  await expect(nav("Margin")).toHaveCount(0);
  await expect(nav("Looped yield")).toBeVisible();
});

for (const query of ["loop", ""])
  for (const width of [1440, 390])
    test(
      (query || "margin") +
        " keeps its ticket steady through funding and risk changes at " +
        width,
      async ({ page }) => {
        await page.setViewportSize({ width, height: 960 });
        await open(page, query + "&wait");
        await expect(
          page
            .locator(".margin-loading .margin-ticket .balance-skeleton")
            .first(),
        ).toBeVisible();
        const skeleton = await height(page);
        await button(page, "Resolve").click();
        const field = page.locator("#margin-multiplier");
        await expect(field).toBeVisible();
        await page.evaluate(() => document.fonts.ready);
        const initial = await height(page);
        expect(Math.abs(initial - skeleton)).toBeLessThan(40);
        await button(page, "SEAL balance").click();
        expect(await height(page)).toBe(initial);
        const amount = page.locator("#margin-amount");
        await expect(amount).toHaveValue("");
        await page.locator("#margin-leverage").press("ArrowRight");
        await expect(amount).toHaveValue("1");
        await field.fill(query ? "7.5" : "3.58");
        await field.press("Tab");
        await expect(page.locator("#margin-notice")).toContainText("Above 3×");
        expect(await height(page)).toBe(initial);
        const review = page.locator(".margin-ticket > .button");
        await expect(review).toBeEnabled();
        await field.fill("28.45");
        await field.press("Tab");
        await expect(field).toHaveValue("28.45");
        await expect(review).toBeDisabled();
        await expect(page.locator("#margin-notice")).toContainText(
          "Aave’s borrowing limit",
        );
        expect(await height(page)).toBe(initial);
        await field.fill("2");
        await field.press("Tab");
        await expect(review).toBeEnabled();
        expect(await height(page)).toBe(initial);
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth),
        ).toBeLessThanOrEqual(width);
      },
    );

test("margin identifies both legs, flips the base, and keeps review in the ticket", async ({
  page,
}) => {
  await open(page);
  await expect(page.locator(".mt-direction")).toHaveText(
    "Borrow USDC to buy WETH.",
  );
  await button(page, "Short WETH").click();
  await expect(page.locator(".mt-direction")).toHaveText(
    "Borrow WETH and sell it for USDC.",
  );
  await button(page, "Swap base and quote assets").click();
  await expect(button(page, "Short USDC")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(page.locator(".mt-direction")).toHaveText(
    "Borrow USDC and sell it for WETH.",
  );
  await button(page, "Base asset").click();
  await page.getByRole("option", { name: /EURC/ }).click();
  await page.locator("#margin-amount").fill("0.1");
  const chart = page.locator(".mt-chart");
  await expect(chart).toContainText("Price history is unavailable");
  await expect(page.getByText(/Example data|Market depth/)).toHaveCount(0);
  const width = (await chart.boundingBox())!.width;
  await button(page, "Review short · EURC").click();
  await expect(page.locator(".mt-layout .margin-dialog-content")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect((await chart.boundingBox())!.width).toBe(width);
  await button(page, "Back").click();
  await expect(page.locator("#margin-amount")).toHaveValue("0.1");
});

for (const query of ["", "loop", "loop&base"])
  test(
    "reviews exact USDC cost, opens and closes " + (query || "margin"),
    async ({ page }) => {
      await open(page, query);
      if (query) await expect(page.getByText("2.31%")).toBeVisible();
      await button(page, "SEAL balance").click();
      await page.locator("#margin-amount").fill("1");
      await page.locator(".margin-ticket > .button").click();
      await button(page, "Relayer · USDC").click();
      await button(page, "Review USDC fee").click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(page.locator(".margin-gas")).toContainText(
        "Relayer fee · 10%",
      );
      await expect(page.locator(".margin-gas")).toContainText("0.1 USDC");
      await button(page, "Pay 1.1 USDC and open").click();
      await button(page, "Done").click();
      await button(page, "Close position").click();
      await expect(page.locator(".margin-dialog-content")).toContainText(
        "idle SEAL balance",
      );
      await expect(page.locator(".margin-gas")).toHaveCount(0);
      await button(page, "Confirm close").click();
      await button(page, "Done").click();
      await expect(page.locator(".margin-position")).toHaveCount(0);
    },
  );
