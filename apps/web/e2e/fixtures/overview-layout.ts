import { expect, type Page } from "./test";

/** Exercise the same wallet geometry on the desktop website and in the Mac shell. */
export async function checkDesktopOverview(page: Page) {
  const card = page.locator(".overview-top > .balance-card");
  await expect(card.locator(".yield-disclosure")).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => {}));
  const { top, middle, bottom } = await card.evaluate((el) => {
    const box = (selector: string) =>
      el.querySelector(selector)!.getBoundingClientRect();
    const bounds = el.getBoundingClientRect();
    return {
      top: box(".card-top").top - bounds.top,
      middle: box(".balance-card-bottom").top - box(".earning-status").bottom,
      bottom: bounds.bottom - box(".yield-disclosure").bottom,
    };
  });
  expect(bottom).toBeCloseTo(top, 0);
  expect(middle).toBeGreaterThan(bottom);

  const tools = page.locator(".topbar-actions");
  const bounds = await Promise.all(
    [/^Network:/, /^Language$/, /^Notifications/, /^Deposit$/].map(
      async (name) => {
        const button = tools.getByRole("button", { name });
        await expect(button).toBeVisible();
        return (await button.boundingBox())!;
      },
    ),
  );
  const gaps = bounds
    .slice(1)
    .map((box, i) => box.x - bounds[i].x - bounds[i].width);
  expect(Math.min(...gaps)).toBeGreaterThan(0);
  expect(Math.max(...gaps) - Math.min(...gaps)).toBeLessThan(1);
}
