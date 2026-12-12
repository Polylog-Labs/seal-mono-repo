import { expect, test } from "./fixtures/test";

for (const hash of ["#planned", "#margin", "#leverage"]) {
  test(`retired sandbox route ${hash} opens the overview`, async ({ page }) => {
    await page.goto("/sandbox" + hash);
    await expect(page.locator(".overview-top")).toBeVisible();
    await expect(page.getByRole("navigation").getByRole("button", {
      name: /^(Margin|Looped yield|Planned features)$/,
    })).toHaveCount(0);
  });
}
