import { expect, test } from "./fixtures/test";
import {
  PHONES,
  checkReview,
  closeButton,
  inReach,
  openReview,
  reviewPanel,
  reviewedActions,
} from "./fixtures/phone-reviews";

/**
 * On a phone (390x844, 375x667 and 430x932) every review's primary action and its ✕ are in reach,
 * as it opens and at its end; a tap on the ✕ returns to the ticket or form with what was entered,
 * and a tap on the primary starts the action. A review has no Cancel: its ✕ closes it, and stays
 * pinned at the top while the review scrolls. A swap, limit order or private quote is submitted
 * from the ticket beside its review on a wide screen; on a phone the review takes the ticket's
 * place, and once showed only Cancel. See fixtures/phone-reviews.ts; on iPhone Safari,
 * review-actions-iphone.spec.ts.
 */
for (const action of Object.keys(reviewedActions))
  test(`on a phone the ${action} review's primary action and ✕ are in reach, the ✕ goes back, and a tap starts it`, ({
    page,
    context,
    hasTouch,
  }) => checkReview({ page, context, hasTouch }, action, PHONES));

test("on a phone the Withdraw panel's Review withdrawal stays in reach, above the keyboard while one is open", async ({
  page,
  context,
}) => {
  // Back from the review, the panel keeps its amount and address.
  const review = await openReview(page, context, "withdrawal", PHONES[1]);
  await closeButton(review).click();
  const panel = reviewPanel(page, "Withdraw");
  const action = panel.getByRole("button", { name: "Review withdrawal" });
  await inReach(action, "as the panel opens");
  // Safari and Chrome shrink only the visual viewport for a keyboard: as a 300 px one does.
  const keyboard = 300;
  await panel.getByLabel("Amount in position shares").focus();
  await page.evaluate((shown) => {
    const visual = window.visualViewport!;
    Object.defineProperty(visual, "height", {
      configurable: true,
      get: () => shown,
    });
    visual.dispatchEvent(new Event("resize"));
  }, PHONES[1].height - keyboard);
  await expect(page.locator("html")).toHaveAttribute("data-keyboard", "open");
  await inReach(action, "with the keyboard open", keyboard);
});

/** On a wide screen, a keyboard's Escape closes a review as its ✕ does. */
test("Escape closes a swap review back to the ticket, as its ✕ does", async ({
  page,
  context,
}) => {
  await openReview(page, context, "market swap", PHONES[0]);
  // On a wide screen the review moves beside the ticket, into the Swap page's own dock.
  await page.setViewportSize({ width: 1440, height: 1000 });
  const review = page.getByRole("dialog", { name: "Review swap" });
  await expect(review).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(review).toHaveCount(0);
  const ticket = page.locator(".swap-page-ticket");
  await expect(ticket.getByLabel("Swap amount", { exact: true })).toHaveValue(
    "10",
  );
  await expect(
    ticket.getByRole("button", { name: "Review swap" }),
  ).toBeVisible();
});

test("the desktop transfer panel shrinks when the review becomes progress", async ({
  page,
  context,
}, info) => {
  await page.route("**/prover.js*", () => {});
  await openReview(page, context, "transfer", PHONES[0]);
  await page.setViewportSize({ width: 1440, height: 1000 });
  const panel = page.locator(".transfers-page .shield-dock .modal:visible");
  await expect(panel).toBeVisible();
  const recipientCheck = panel.getByRole("checkbox", { name: /^I checked/ });
  if (await recipientCheck.count()) await recipientCheck.check();
  const reviewHeight = await panel.evaluate(
    (modal) => modal.getBoundingClientRect().height,
  );
  await panel.getByRole("button", { name: "Confirm transfer" }).click();
  await expect(
    panel.getByRole("region", { name: "Transaction progress" }),
  ).toBeVisible();
  await expect
    .poll(() => panel.evaluate((modal) => modal.getBoundingClientRect().height))
    .toBeLessThan(reviewHeight);
  await expect(
    page.getByRole("region", { name: "Your transfers" }),
  ).toBeVisible();
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
  await page.screenshot({
    path: info.outputPath("compact-transfer-progress.png"),
  });
});

test("Escape steps a Withdraw review back to its form, as its ✕ does; again, it closes the panel", async ({
  page,
  context,
}) => {
  const review = await openReview(page, context, "withdrawal", PHONES[0]);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await expect(review).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(review).toHaveCount(0);
  const panel = reviewPanel(page, "Withdraw");
  await expect(panel.getByLabel("Amount in position shares")).toHaveValue("10");
  await expect(panel).toContainText(/dEaD/i);
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
});
