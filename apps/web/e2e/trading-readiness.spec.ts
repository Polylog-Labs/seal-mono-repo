import { expect, test } from "./fixtures/test";
import { serveSwapQuotes } from "./swap-quote-fixture";

for (const width of [1440, 390, 320]) {
  test(`swap page preserves the review draft at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 1000 });
    await serveSwapQuotes(page);
    await page.goto("/sandbox?network=ethereum#swap");
    const ticket = page.locator(".swap-page-ticket");
    // Each side of the ticket says where it is paid and received.
    await expect(ticket.getByTitle("Pay on Sandbox")).toHaveText("Sell");
    await expect(ticket.getByTitle("Receive on Sandbox")).toHaveText("Buy");
    // Even on small phones the network remains available in the header.
    const banner = page.getByRole("banner");
    await expect(
      banner.getByRole("button", { name: "Network: Sandbox", exact: true }),
    ).toBeInViewport({ ratio: 1 });
    await expect(banner.locator(".network-logo-sandbox")).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    const review = ticket.getByRole("button", {
      name: "Review swap",
      exact: true,
    });
    const amount = ticket.getByLabel("Swap amount", { exact: true });
    const output = ticket.getByLabel("Estimated swap output", { exact: true });
    await expect(review).toBeDisabled();
    await ticket.getByRole("button", { name: "Swap to", exact: true }).click();
    await page.getByRole("option", { name: /^WETH / }).click();
    await amount.fill("125.5");
    await expect(output).toContainText(/[0-9]/);
    await expect(review).toBeEnabled();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await page.screenshot({
      path: test.info().outputPath(`swap-page-${width}.png`),
      fullPage: true,
    });
    await review.click();
    // The review carries the ticket's draft: 125.5 USDC sold for WETH.
    const dialog = page.getByRole("dialog", { name: "Review swap" });
    const details = dialog.getByRole("region", {
      name: "Swap details",
      exact: true,
    });
    await expect(details).toContainText(
      /Total private balance debited\s*125\.5 USDC/,
    );
    await expect(details).toContainText(
      /Expected received\s*[0-9][0-9.,]* WETH/,
    );
    await expect(
      dialog.getByRole("button", { name: "Confirm demo swap", exact: true }),
    ).toBeEnabled();
    await dialog
      .getByRole("button", {
        name: width <= 760 ? "Back" : "Close dialog",
        exact: true,
      })
      .click();
    await expect(dialog).toHaveCount(0);
    await ticket
      .getByRole("button", { name: "Reverse swap direction", exact: true })
      .click();
    await expect(amount).toHaveValue("");
    await expect(output).toHaveText("0");
    await expect(
      ticket.getByRole("button", { name: "Swap from", exact: true }),
    ).toContainText("WETH");
    await expect(review).toBeDisabled();
  });
}
