import { expect, test } from "./fixtures/test";

test("Private quotes separate the ticket, makers and action on phones and desktop", async ({
  page,
}) => {
  for (const width of [1263, 390, 320]) {
    await page.setViewportSize({ width, height: 860 });
    await page.goto("/e2e/fixtures/swap-route.html?state=idle&amount=");
    const summary = page.getByRole("region", { name: "Makers" });
    await expect(summary).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const cards = await page
      .locator(
        ".trade-visibility, .swap-amount-cards, .dark-pool-makers, .swap-page-review",
      )
      .evaluateAll((nodes) =>
        nodes.map((el) => el.getBoundingClientRect().toJSON()),
      );
    expect(cards).toHaveLength(4);
    const gaps = cards.slice(1).map((card, i) => card.top - cards[i].bottom);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(10);
    expect(Math.max(...gaps) - Math.min(...gaps)).toBeLessThan(1);
    await summary.getByRole("button", { name: "Makers" }).click();
    const panel = page.getByRole("dialog", { name: "Makers" });
    await expect(panel).toBeVisible();
    if (width < 760) {
      await expect(panel.getByRole("button", { name: "Back" })).toBeVisible();
    }
    const heading = (await panel
      .getByRole("heading", { name: "Makers" })
      .boundingBox())!;
    const tabs = panel.getByRole("group", { name: "Ask which makers" });
    expect(
      (await tabs.boundingBox())!.y - heading.y - heading.height,
    ).toBeGreaterThanOrEqual(10);
    await tabs.getByRole("button", { name: "My list" }).click();
    const choices = panel.getByRole("checkbox");
    await choices.first().uncheck();
    await tabs.getByRole("button", { name: "My list" }).click();
    await expect(choices.first()).not.toBeChecked();
    await tabs.getByRole("button", { name: "One maker" }).click();
    await expect(panel.getByRole("radio").last()).toBeChecked();
    await expect(panel.locator(".rfq-maker-pair")).toHaveCount(3);
    expect(
      await panel.evaluate((el) =>
        [
          ...el.querySelectorAll(".rfq-maker-card, .rfq-maker-pair, button"),
        ].every((node) => node.scrollWidth <= node.clientWidth + 1),
      ),
    ).toBe(true);
    await tabs.getByRole("button", { name: "All makers" }).click();
    await expect(panel.getByRole("radio")).toHaveCount(0);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
  }
});
