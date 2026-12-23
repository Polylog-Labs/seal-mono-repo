import { expect, test } from "@playwright/test";

test("a phone can reach the same sections and docs from the sticky header", async ({
  browser,
}) => {
  const page = await browser.newPage({
    viewport: { width: 320, height: 568 },
    hasTouch: true,
  });
  try {
    await page.goto("/");
    const toggle = page.getByRole("button", { name: "Main navigation" });
    const nav = page.locator(".landing-nav");
    await expect(nav).toBeHidden();
    await toggle.tap();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(nav.getByRole("link")).toHaveText([
      "About",
      "Trade",
      "Agents",
      "Build",
      "How it works",
      "Principles",
      "Docs",
    ]);
    await expect(nav.getByRole("link", { name: "Docs" })).toHaveAttribute(
      "href",
      /\/$/,
    );
    await nav.getByRole("link", { name: "Trade" }).tap();
    await expect(page).toHaveURL(/#trading$/);
    await expect(nav).toBeHidden();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.tap();
    await expect(nav.getByRole("link", { name: "Trade" })).toHaveAttribute(
      "aria-current",
      "location",
    );
    await page.locator("[data-languages] summary").tap();
    await expect(nav).toBeHidden();
    await expect(page.locator(".language-list")).toBeVisible();
    await toggle.tap();
    await expect(page.locator(".language-list")).toBeHidden();
    await expect(nav).toBeVisible();
    await page.locator(".site-header .wordmark").tap();
    await expect(nav).toBeHidden();
  } finally {
    await page.close();
  }
});

for (const [path, width] of [
  ["/", 900],
  ["/ru", 1100],
] as const) {
  test(`navigation switches at ${width}px on ${path} and closes on Escape`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 360 });
    await page.goto(path);
    const toggle = page.locator(".nav-toggle");
    const nav = page.locator(".landing-nav");
    await expect(toggle).toBeVisible();
    await expect(nav).toBeHidden();
    await toggle.press("Enter");
    await page.keyboard.press("Tab");
    await expect(nav.getByRole("link").first()).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(nav).toBeHidden();
    await expect(toggle).toBeFocused();
    await toggle.click();
    await expect(nav.getByRole("link")).toHaveCount(7);
    const docs = nav.getByRole("link").last();
    await docs.scrollIntoViewIfNeeded();
    await expect(docs).toBeInViewport();
    await page.setViewportSize({ width: width + 1, height: 720 });
    await expect(toggle).toBeHidden();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(nav).toBeVisible();
    await page.setViewportSize({ width, height: 720 });
    await expect(nav).toBeHidden();
  });
}
