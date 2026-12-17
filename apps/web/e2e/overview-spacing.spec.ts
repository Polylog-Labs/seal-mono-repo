import { expect, test } from "./fixtures/test";
import mock from "../test-support/fork-deployment.ts";
import { installPool } from "./fixtures/seal-pool";
import { createAccount } from "./fixtures/account-setup";

test("the Overview's sections sit the same distance apart", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await installPool(page, mock);
  await createAccount(page);
  await expect(page.locator(".activity-panel").first()).toBeVisible();
  await expect(page.locator(".overview-orders")).toBeVisible();
  const gaps = await page.evaluate(() => {
    const boxes = [
      ".overview-top",
      ".overview-orders",
      ".assets-panel",
      ".activity-panel",
    ].map((selector) =>
      document.querySelector(selector)!.getBoundingClientRect(),
    );
    return boxes
      .slice(1)
      .map((box, i) => Math.round(box.top - boxes[i].bottom));
  });
  expect(gaps[0]).toBeGreaterThan(0);
  expect(gaps).toEqual([gaps[0], gaps[0], gaps[0]]);
});
