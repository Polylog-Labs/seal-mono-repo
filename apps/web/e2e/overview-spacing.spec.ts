import { expect, test } from "./fixtures/test";
import mock from "../test-support/fork-deployment.ts";
import { installPool } from "./fixtures/seal-pool";

test("the Overview's sections sit the same distance apart", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await installPool(page, mock);
  await page.goto("/");
  await expect(page.locator(".activity-panel").first()).toBeVisible();
  const gaps = await page.evaluate(() => {
    const box = (selector: string) =>
      document.querySelector(selector)!.getBoundingClientRect();
    return {
      topToAssets: Math.round(
        box(".assets-panel").top - box(".overview-top").bottom,
      ),
      assetsToActivity: Math.round(
        box(".activity-panel").top - box(".assets-panel").bottom,
      ),
    };
  });
  expect(gaps.assetsToActivity).toBe(gaps.topToAssets);
});
