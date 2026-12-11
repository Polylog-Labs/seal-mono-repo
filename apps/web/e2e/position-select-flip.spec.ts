import { expect, test } from "./fixtures/test";

/** A position picker near the page's end opens upward instead of making the page longer. */
test("a position picker at the bottom of the page opens upward", async ({
  page,
}) => {
  await page.goto("/e2e/fixtures/position-select.html");
  // Measured once the page has settled: its styles and fonts are in.
  await expect(
    page.getByRole("button", { name: /Pay the fee from/ }),
  ).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  const height = await page.evaluate(
    () => document.documentElement.scrollHeight,
  );
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await page.getByRole("button", { name: /Pay the fee from/ }).click();
  const menu = page.getByRole("listbox");
  await expect(menu).toBeVisible();
  await expect(menu).toHaveClass(/opens-up/);
  const box = (await menu.boundingBox())!;
  const trigger = (await page
    .getByRole("button", { name: /Pay the fee from/ })
    .boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(trigger.y);
  // The page is as long as before: nothing below the card grew.
  expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBe(
    height,
  );
});

test("with room below, it opens downward", async ({ page }) => {
  await page.goto("/e2e/fixtures/position-select.html?top");
  await page.getByRole("button", { name: /Pay the fee from/ }).click();
  const menu = page.getByRole("listbox");
  await expect(menu).toBeVisible();
  await expect(menu).not.toHaveClass(/opens-up/);
});
