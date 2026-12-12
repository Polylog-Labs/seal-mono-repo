import { expect, test } from "./fixtures/test";
import { navigateMobile } from "./mobile-navigation";

for (const width of [320, 390, 760]) {
  test(`pool illustration leaves space below mobile copy at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/sandbox");
    await navigateMobile(page, "Pool");
    const card = page.locator(".pool-art-card");
    await expect(card).toContainText(
      "Transfers stay invested until withdrawn.",
    );
    const text = await card.locator(":scope > div").boundingBox();
    const image = await card.locator("img").boundingBox();
    expect(text).not.toBeNull();
    expect(image).not.toBeNull();
    expect(image!.y - (text!.y + text!.height)).toBeGreaterThanOrEqual(23);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
  });
}
