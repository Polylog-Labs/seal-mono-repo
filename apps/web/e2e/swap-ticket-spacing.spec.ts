import { expect, test, type Page } from "./fixtures/test";
import mock from "../test-support/fork-deployment.ts";
import { servePool } from "./fixtures/seal-pool";
import { openPage } from "./fixtures/account-setup";

/** The space between the swap ticket's button and the card above it (the Buy card). */
async function gapAboveButton(page: Page) {
  return page
    .locator(".swap-page-ticket .swap-page-review")
    .evaluate((button) => {
      const above = button.previousElementSibling!;
      return (
        button.getBoundingClientRect().top -
        above.getBoundingClientRect().bottom
      );
    });
}

for (const [label, width, height] of [
  ["desktop", 1440, 1000],
  ["phone", 390, 844],
] as const) {
  test(`the swap ticket's button keeps clear of the Buy card (${label})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await page.route("https://**/*", (route) => route.abort());
    await servePool(page, mock);
    await page.goto("/?page=status");
    await openPage(page, "Swap");
    const button = page.locator(".swap-page-ticket .swap-page-review");
    await expect(button).toBeVisible();
    // Scrolled to the card's end on a phone, where the button rests in place.
    await button.scrollIntoViewIfNeeded();
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    expect(await gapAboveButton(page)).toBeGreaterThanOrEqual(8);
  });
}
