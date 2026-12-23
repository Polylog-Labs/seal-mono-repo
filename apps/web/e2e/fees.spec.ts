import { openPage, openSandboxDeposit } from "./fixtures/account-setup";
import { expect, test } from "./fixtures/test";
import { openReviewPanel } from "./modal-review";
import config from "../public/preview-config.json" with { type: "json" };

test.beforeEach(async ({ page }) => {
  await page.route("**/api/market?kind=rates*", (route) =>
    route.fulfill({
      json: {
        rates: config.tokens.map(({ symbol }) => ({
          symbol,
          apr: 0.045,
          fetchedAt: Date.now(),
        })),
      },
    }),
  );
});
for (const width of [1440, 390, 360]) {
  test(`launch fees and immutable caps remain readable at ${width}px`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: 950 });
    await page.goto("/sandbox#settings");
    const panel = page.getByRole("region", {
      name: "Protocol fees",
      exact: true,
    });
    await expect(panel).toBeVisible();
    expect((await panel.boundingBox())!.height).toBeLessThan(470);
    await panel
      .getByText("Caps, scheduled changes & policy", { exact: true })
      .click();
    // Earned yield carries no protocol fee any more: trades are the only fee, at 0% and capped.
    await expect(
      panel.getByRole("row", { name: /Swap and limit-order fills/ }),
    ).toContainText("No protocol fee0.25%None");
    for (const name of [/^Deposit/, /^Withdrawal/, /^Position conversion/])
      await expect(panel.getByRole("row", { name })).toContainText(
        "0%No fee parameterCannot be enabled",
      );
    await expect(panel).not.toContainText(/share of earned Aave yield/i);
    await expect(panel).toContainText(
      "Earned Aave yield carries no protocol fee",
    );
    await expect(panel).toContainText("caps it at 0.25%");
    await expect(panel).toContainText("14 days' notice");
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    await panel.screenshot({ path: info.outputPath(`fee-panel-${width}.png`) });
    await panel.getByRole("button", { name: "View pool" }).click();
    await expect(page).toHaveURL(
      (url) => url.pathname === "/sandbox" && url.hash === "#pool",
    );
  });
}
test("configured swap tiers apply in the sandbox while deposits and withdrawals stay free", async ({
  page,
}) => {
  await page.route("**/preview-config.json", (route) =>
    route.fulfill({
      json: {
        ...config,
        // Sandbox swap tiers only: earned yield has no fee parameter.
        protocolFees: {
          stableSwapBps: 10,
          otherSwapBps: 25,
        },
      },
    }),
  );
  await page.goto("/sandbox");
  // Swapping has its own page; its review opens in the side dock.
  await openPage(page, "Swap");
  const dialog = page.getByRole("dialog");
  const ticket = page.getByRole("region", { name: "Swap assets" });
  const amount = ticket.getByLabel("Swap amount", { exact: true });
  const review = ticket.getByRole("button", {
    name: "Review swap",
    exact: true,
  });
  await amount.fill("23829.126535");
  await expect(amount).toHaveAccessibleDescription(
    "Your demo balance must cover the amount and swap fee.",
  );
  await expect(review).toBeDisabled();
  await ticket.getByRole("button", { name: "MAX" }).click();
  await expect(review).toBeEnabled();
  await expect(ticket.getByRole("alert")).toHaveCount(0);
  await amount.fill("1000");
  await review.click();
  await expect(dialog).toContainText("SEAL swap fee · 0.1%");
  await expect(dialog).toContainText("1,001 USDC");
  await dialog.getByRole("button", { name: /^(Back|Close dialog)$/ }).click();
  await ticket.getByRole("button", { name: "Swap to", exact: true }).click();
  await page.getByRole("option", { name: /^WETH/ }).click();
  await amount.fill("1000");
  await review.click();
  await expect(dialog).toContainText("SEAL swap fee · 0.25%");
  await expect(dialog).toContainText("1,002.5 USDC");
  await dialog.getByRole("button", { name: /^(Back|Close dialog)$/ }).click();
  // Deposit and Withdraw share the detailed funds panel.
  await openSandboxDeposit(page);
  await dialog.getByRole("tab", { name: "Unshield", exact: true }).click();
  await page.getByLabel("You unshield", { exact: true }).fill("100");
  await openReviewPanel(page);
  await page
    .getByRole("button", { name: "Review unshielding", exact: true })
    .click();
  await expect(dialog.getByText("Privacy fee", { exact: true })).toHaveCount(0);
  await dialog.getByRole("button", { name: /^(Back|Close dialog)$/ }).click();
  await openSandboxDeposit(page);
  await page.getByLabel("You shield", { exact: true }).fill("100");
  await expect(dialog).not.toContainText("SEAL deposit fee");
  await expect(dialog).toContainText("Network costs");
});
