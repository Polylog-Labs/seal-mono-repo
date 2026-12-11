import { expect, test, type Page } from "./fixtures/test";

/**
 * The panel before an action whose note a maker saw: it leads with the action, in the token at
 * the app's precision, says plainly why and what it costs, and never shows raw shares or the
 * note's whole value as its hero. See fixtures/refresh-review.tsx.
 */
const shotDir = process.env.SEAL_REFRESH_REVIEW_SHOTS;
const shot = async (page: Page, name: string) => {
  if (shotDir)
    await page.screenshot({
      path: `${shotDir}/${name}.png`,
      animations: "disabled",
    });
};

for (const [name, viewport] of [
  ["desktop", { width: 1280, height: 900 }],
  ["phone", { width: 390, height: 900 }],
] as const)
  test(`withdrawing from a note a maker saw: the withdrawal leads, the refresh is one plain step (${name})`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.goto("/e2e/fixtures/refresh-review.html");
    await expect(
      page.getByRole("heading", { name: "Refresh your note first" }),
    ).toBeVisible();
    const hero = page.locator(".review-amount");
    await expect(hero.locator("strong")).toHaveText("1,000 USDC");
    await expect(hero.locator(".review-amount-caption")).toHaveText(
      "To withdraw 1,000 USDC, first refresh the note it comes from.",
    );
    await expect(page.locator(".funds-review .fine-print")).toHaveText(
      "A maker saw your 1,993.941604 USDC note in a private quote that didn’t settle. One private step gives it a new identity: still yours, same amount, minus a 0.367895 USDC fee. Next: review your withdrawal of 1,000 USDC.",
    );
    const terms = page.getByRole("complementary", {
      name: "Transaction review",
    });
    expect(
      await terms
        .locator(".swap-detail")
        .evaluateAll((rows) =>
          rows.map((row) => row.textContent?.replace(/\s+/g, " ").trim()),
        ),
    ).toEqual([
      "Note1,993.941604 USDC",
      "Relay fee0.367895 USDC",
      "NextReview your withdrawal",
    ]);
    await expect(
      page.getByRole("button", { name: "Refresh note" }),
    ).toBeVisible();
    await expect(page.locator("body")).not.toContainText(/shares|\d\.\d{7,}/);
    await shot(page, `withdrawal-${name}`);
  });

test("swaps and payments get the same panel, named for their action", async ({
  page,
}) => {
  for (const [what, lead] of [
    ["trade", "To swap 1,000 USDC, first refresh the note it comes from."],
    ["payment", "To send 1,000 USDC, first refresh the note it comes from."],
  ] as const) {
    await page.goto(`/e2e/fixtures/refresh-review.html?for=${what}`);
    await expect(page.locator(".review-amount-caption")).toHaveText(lead);
  }
});
