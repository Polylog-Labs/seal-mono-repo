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
        const funding = page.getByRole("group", { name: "Funding" });
        await expect(funding.getByRole("button")).toHaveText([
          "SEAL balance",
          "Wallet",
        ]);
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

test("a USDC balance cannot back a WETH long and the ticket explains how to fund it", async ({
  page,
}) => {
  await open(page, "usdcOnly");
  const hint = page.locator("#margin-collateral-hint");
  await expect(hint).toHaveText(
    "You need WETH as collateral to go long. You can wrap ETH or swap USDC for WETH.",
  );
  await expect(page.locator("#margin-amount")).toHaveAccessibleDescription(
    /WETH as collateral/,
  );
  await page.locator("#margin-amount").fill("1");
  await expect(button(page, "Review long · WETH")).toBeDisabled();
  await button(page, "SEAL balance").click();
  await expect(hint).toContainText(
    "You need ETH or WETH as collateral to go long.",
  );
  await expect(hint).toContainText("You borrow USDC");
  await button(page, "Short WETH").click();
  await expect(hint).toHaveCount(0);
  await button(page, "Wallet").click();
  await expect(hint).toHaveCount(0);
  await button(page, "Swap base and quote assets").click();
  await expect(hint).toContainText("WETH as collateral to go short.");
  await open(page, "usdcOnly&hidden");
  await expect(hint).toHaveCount(0);
});

for (const [network, width] of [
  ["ethereum", 1440],
  ["base", 375],
] as const)
  test(`opening with Aave ETH on ${network} suggests idle ETH without requiring it`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await open(page, network + "&aaveEth");
    const hint = page.locator("#margin-collateral-hint");
    const amount = page.locator("#margin-amount");
    await expect(hint).toHaveCount(0);
    await button(page, "SEAL balance").click();
    await expect(amount).toHaveAccessibleDescription(/idle ETH first/);
    await expect(hint).toContainText("Overview → ETH → Stop earning");
    await amount.fill("0.1");
    await button(page, "Review long · WETH").click();
    await expect(page.locator(".margin-dialog-content")).toContainText(
      "ETH · Aave",
    );
    await button(page, "Back").click();
    await button(page, "SEAL position").click();
    await page.getByRole("option", { name: /^ETH Ether/ }).click();
    await expect(hint).toHaveCount(0);
    await expect(amount).toHaveValue("0.1");
    await button(page, "SEAL position").click();
    await page.getByRole("option", { name: /on Aave/ }).click();
    await expect(hint).toBeVisible();
    await button(page, "Short WETH").click();
    await expect(hint).toHaveCount(0);
  });

test("the idle ETH suggestion respects hidden balances and conversion availability", async ({
  page,
}) => {
  for (const query of ["hidden", "noConversion", "loop"]) {
    await open(page, "aaveEth&" + query);
    await button(page, "SEAL balance").click();
    await expect(page.locator("#margin-collateral-hint")).toHaveCount(0);
  }
});

test("the margin calculator works without a ticket and keeps the example separate", async ({
  page,
}) => {
  await open(page);
  const ticket = page.locator("#margin-amount");
  await expect(ticket).toHaveValue("");
  await button(page, "Calculator").click();
  const calculator = page.locator("[data-trade-calculator]");
  const field = (name: string) =>
    calculator.getByRole("textbox", { name: name + " USDC", exact: true });
  const pnl = calculator.locator("[data-trade-pnl]");
  const liquidation = calculator.locator("[data-trade-liquidation]");
  const chart = calculator.getByRole("img");
  await expect(field("Entry price")).toHaveValue("2000");
  await expect(field("Expected price")).toHaveValue("2400");
  await expect(pnl).toHaveText("+$400.00");
  await field("Entry price").fill("3000");
  await expect(field("Expected price")).toHaveValue("3600");
  await expect(calculator.locator("[data-trade-return]")).toHaveText(
    "+40.0% on margin",
  );
  await expect(calculator.locator("[data-trade-notional]")).toHaveText(
    "2,000 USDC",
  );
  // The fixture uses 84% rather than the landing page's example threshold.
  await expect(liquidation).toHaveText("1,785.71 USDC");
  await expect(chart).toBeVisible();
  await field("Expected price").fill("1500");
  await expect(calculator.locator("[data-trade-notice]")).toContainText(
    "Liquidation would happen",
  );
  await expect(pnl).toHaveText("—");
  await expect(chart).toBeHidden();
  await button(page, "1×").click();
  await expect(liquidation).toHaveText("None · no borrowing");
  await expect(pnl).toHaveText("−$500.00");
  await field("Expected price").fill("");
  await expect(calculator.locator(".trade-error")).toBeVisible();
  await field("Expected price").fill("2400");
  await button(page, "5×").click();
  await calculator.getByText("Short ↘").click();
  await expect(calculator.getByRole("slider")).toHaveValue("3.5");
  await expect(pnl).toHaveText("+$700.00");
  await button(page, "2×").click();
  await expect(liquidation).toHaveText("3,780 USDC");
  await expect(pnl).toHaveText("+$400.00");
  await field("Margin value").fill("500");
  await expect(pnl).toHaveText("+$200.00");
  await expect(ticket).toHaveValue("");
  await expect(button(page, "Long WETH")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await button(page, "Open positions 0").click();
  await expect(calculator).toBeHidden();
  await ticket.fill("0.1");
  await button(page, "Calculator").click();
  await expect(pnl).toHaveText("+$200.00");
  await expect(ticket).toHaveValue("0.1");
});

test("the mobile calculator reseeds prices and units when the pair changes", async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await open(page, "base");
  await button(page, "Short WETH").click();
  await button(page, "Calculator").click();
  const calculator = page.locator("[data-trade-calculator]");
  await expect(calculator.locator('[name="target"]')).toHaveValue("1600");
  await button(page, "Swap base and quote assets").click();
  await expect(
    calculator.getByRole("textbox", { name: "Entry price WETH" }),
  ).toHaveValue("0.0005");
  await expect(calculator.locator('[name="target"]')).toHaveValue("0.0004");
  await expect(calculator.getByRole("img")).toHaveAccessibleName(
    "Profit and loss by USDC price",
  );
  await expect(calculator.getByRole("img")).toHaveAccessibleDescription(
    /Entry price 0.0005 WETH/,
  );
  await expect(calculator.locator("[data-trade-liquidation]")).toHaveText(
    "0.00063 WETH",
  );
  await calculator.locator('[name="margin"]').fill("0.001");
  await expect(calculator.locator("[data-trade-pnl]")).toHaveText(
    "+0.0004 WETH",
  );
  await expect(calculator.locator(".trade-chart-legend")).toContainText(
    "USDC price (WETH)",
  );
  const chartBounds = await calculator.getByRole("img").evaluate((chart) => {
    const box = chart.getBoundingClientRect();
    return [...chart.querySelectorAll("text")].every((label) => {
      const { left, right } = label.getBoundingClientRect();
      return left >= box.left && right <= box.right;
    });
  });
  expect(chartBounds).toBe(true);
  await page.setViewportSize({ width: 320, height: 812 });
  await calculator.locator('[name="entry"]').fill("0.00062173423");
  await calculator.locator('[name="entry"]').blur();
  for (const field of await calculator.getByRole("textbox").all()) {
    expect(await field.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
      true,
    );
  }
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(320);
});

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
  await expect(button(page, "Relayer · USDC")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect((await chart.boundingBox())!.width).toBe(width);
  await button(page, "Back").click();
  await expect(page.locator("#margin-amount")).toHaveValue("0.1");
});

for (const query of ["", "base", "loop", "loop&base"])
  test(
    "reviews exact USDC cost, opens and closes " + (query || "margin"),
    async ({ page }) => {
      await open(page, query);
      const loop = query.includes("loop");
      if (loop) await expect(page.getByText("2.31%")).toBeVisible();
      await button(page, "SEAL balance").click();
      await page.locator("#margin-amount").fill("1");
      await page.locator(".margin-ticket > .button").click();
      const relayer = button(page, "Relayer · USDC");
      await expect(relayer).toHaveAttribute("aria-pressed", String(!loop));
      if (loop) await relayer.click();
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

for (const [width, funding] of [
  [1440, "Wallet"],
  [375, "SEAL balance"],
] as const) {
  test(
    "edits an open position and shows equity and P&L with " + funding,
    async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await open(page);
      await button(page, funding).click();
      await page.locator("#margin-amount").fill("1");
      await button(page, "Review long · WETH").click();
      await button(page, "Wallet · ETH").click();
      await expect(button(page, "Wallet · ETH")).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      await button(page, "Open position").click();
      await button(page, "Done").click();
      const row = page.locator(".margin-position");
      await expect(row).toContainText("$1,999.00");
      await expect(row).toContainText("−$1.00");
      for (const [action, input] of [
        ["Add collateral", "0.1"],
        ["Repay debt", "100"],
        ["Increase leverage", "0.05"],
        ["Reduce leverage", "500"],
      ]) {
        await button(page, "Manage").click();
        await button(page, action).click();
        const field = page.locator("#margin-amount");
        await field.fill(input);
        if (action === "Increase leverage") {
          await page.locator("#margin-multiplier").fill("2.5");
          await field.focus();
        }
        if (action === "Reduce leverage") {
          await field.fill("999999");
          await expect(button(page, "Review changes")).toBeDisabled();
          await field.fill(input);
        }
        await button(page, "Review changes").click();
        const panel = page.locator(".margin-ticket");
        await expect(panel).toContainText("Health factor");
        await expect(panel).toContainText("Equity");
        await expect(panel).toContainText(action);
        await expect(panel).toContainText(funding);
        if (action === "Reduce leverage") {
          // A wrapped decimal can leave a misleading "1 WETH" on its own line.
          const payout = panel
            .locator(".margin-line")
            .filter({ hasText: "You receive at least" })
            .locator("dd");
          expect(
            await payout.evaluate((dd) => {
              const range = document.createRange();
              range.selectNodeContents(dd);
              return new Set(
                Array.from(range.getClientRects(), (rect) => rect.top),
              ).size;
            }),
          ).toBe(1);
        }
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth),
        ).toBeLessThanOrEqual(width);
        await button(page, "Confirm changes").click();
        await expect(panel).toContainText("Position updated");
        await button(page, "Done").click();
        await expect(row).toHaveCount(1);
        if (action === "Add collateral" || action === "Repay debt")
          await expect(row).toContainText("−$1.00");
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth),
        ).toBeLessThanOrEqual(width);
      }
      await button(page, "Close position").click();
      await button(page, "Confirm close").click();
      await button(page, "Done").click();
      await expect(row).toHaveCount(0);
    },
  );
}
