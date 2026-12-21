import { expect, test, type Locator } from "@playwright/test";

const fits = (chart: Locator) =>
  chart.evaluate((element: SVGSVGElement) => {
    const box = element.querySelector("g")!.getBBox();
    const view = element.viewBox.baseVal;
    return (
      box.x >= view.x &&
      box.y >= view.y &&
      box.x + box.width <= view.x + view.width &&
      box.y + box.height <= view.y + view.height
    );
  });

test("leverage calculator in Trade estimates P&L and liquidation from its inputs", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/#trading");
  const calculator = page
    .locator("#trading .trading-side")
    .locator("[data-trade-calculator]");
  await calculator.scrollIntoViewIfNeeded();
  await expect(
    calculator.getByRole("heading", { name: "LEVERAGE CALCULATOR" }),
  ).toBeVisible();
  await expect(calculator.locator(".inline-status")).toHaveText("WETH / USDC");
  const field = (name: string) =>
    calculator.getByRole("textbox", { name: `${name} USDC`, exact: true });
  await expect(field("Margin value")).toHaveValue("1000");
  await expect(field("Entry price")).toHaveValue("3000");
  await expect(field("Expected price")).toHaveValue("3600");
  const slider = calculator.getByRole("slider", { name: "Leverage" });
  await expect(slider).toHaveValue("2");
  await expect(calculator.getByRole("radio", { name: /Long/ })).toBeChecked();
  const pnl = calculator.locator("[data-trade-pnl]");
  const returns = calculator.locator("[data-trade-return]");
  const notional = calculator.locator("[data-trade-notional]");
  const liquidation = calculator.locator("[data-trade-liquidation]");
  const chart = calculator.locator("[data-trade-chart]");
  await expect(pnl).toHaveText("+$400.00");
  await expect(returns).toHaveText("+40.0% on margin");
  await expect(notional).toHaveText("2,000 USDC");
  await expect(liquidation).toHaveText("1,807.23 USDC");
  expect(await fits(chart), "The plot fits the SVG viewport").toBe(true);

  await calculator.getByRole("button", { name: "5×", exact: true }).click();
  await expect(calculator.locator("[data-leverage-value]")).toHaveText("5×");
  await expect(pnl).toHaveText("+$1,000.00");
  await expect(returns).toHaveText("+100.0% on margin");
  await expect(notional).toHaveText("5,000 USDC");
  await expect(liquidation).toHaveText("2,891.57 USDC");

  await calculator.getByRole("button", { name: "1×", exact: true }).click();
  await expect(liquidation).toHaveText("None · no borrowing");
  await calculator.getByRole("button", { name: "2×", exact: true }).click();

  // The expected price follows the entry price until it is typed.
  await field("Entry price").fill("2000");
  await expect(field("Expected price")).toHaveValue("2400");
  await field("Entry price").fill("3000");

  await field("Expected price").fill("1500");
  await expect(pnl).toHaveText("—");
  await expect(calculator.locator("[data-trade-notice]")).toContainText(
    "Liquidation would happen",
  );
  await expect(chart).toBeHidden();
  await expect(calculator.locator(".trade-chart-legend")).toBeHidden();
  await field("Expected price").fill("");
  await expect(calculator.locator(".trade-error")).toBeVisible();
  await expect(chart).toBeHidden();

  // A short profits when the price falls.
  await field("Expected price").fill("2400");
  await calculator
    .locator(".trade-direction label")
    .filter({ hasText: "Short" })
    .click();
  await expect(calculator.getByRole("radio", { name: /Short/ })).toBeChecked();
  await expect(slider).toHaveAttribute("max", "3.5");
  await expect(
    calculator.getByRole("button", { name: "5×", exact: true }),
  ).toBeHidden();
  await expect(pnl).toHaveText("+$400.00");
  await expect(returns).toHaveText("+40.0% on margin");
  await expect(liquidation).toHaveText("3,510 USDC");
  await expect(chart).toBeVisible();
  expect(await fits(chart)).toBe(true);
});

test("switching from a 5× long caps the short at a healthy 3.5×", async ({
  page,
}) => {
  await page.goto("/#trading");
  const calculator = page.locator("[data-trade-calculator]");
  const slider = calculator.getByRole("slider");
  const tick = (name: string) =>
    calculator.getByRole("button", { name, exact: true });
  await tick("5×").click();
  await calculator
    .locator(".trade-direction label")
    .filter({ hasText: "Short" })
    .click();
  await expect(slider).toHaveValue("3.5");
  await expect(tick("4×")).toBeHidden();
  await expect(tick("5×")).toBeHidden();
  await expect(tick("3.5×")).toHaveAttribute("aria-pressed", "true");
  await slider.press("ArrowRight");
  await expect(slider).toHaveValue("3.5");
  await expect(calculator.locator("[data-trade-notice]")).toBeHidden();
  await expect(calculator.locator("[data-trade-pnl]")).toHaveText("+$700.00");
  await expect(calculator.locator("[data-trade-chart]")).toBeVisible();
  await calculator
    .locator(".trade-direction label")
    .filter({ hasText: "Long" })
    .click();
  await expect(slider).toHaveAttribute("max", "5");
  await expect(tick("3.5×")).toBeHidden();
  await expect(tick("5×")).toBeVisible();
});

test("Trade links go to pages that exist: the sandbox opens Swap", async ({
  page,
}) => {
  await page.goto("/");
  const trading = page.locator("#trading");
  await expect(
    trading.getByRole("link", { name: "Try trading in the sandbox" }),
  ).toHaveAttribute(
    "href",
    "http://127.0.0.1:5196/sandbox?network=ethereum#swap",
  );
  // The app has no margin page and the docs no margin guide.
  for (const link of await page.locator("a[href]").all()) {
    const href = new URL((await link.getAttribute("href"))!, page.url());
    expect(href.hash).not.toBe("#margin");
    expect(href.pathname).not.toMatch(/\/margin\/?$/);
  }
});

test("the calculator reads in the page's language", async ({ page }) => {
  await page.goto("/ru");
  const calculator = page.locator("[data-trade-calculator]");
  await calculator.scrollIntoViewIfNeeded();
  await expect(
    calculator.getByRole("heading", { name: "КАЛЬКУЛЯТОР ПЛЕЧА" }),
  ).toBeVisible();
  await expect(calculator.getByText("Размер маржи")).toBeVisible();
  await expect(calculator.locator("[data-trade-return]")).toHaveText(
    "+40.0% на маржу",
  );
});
