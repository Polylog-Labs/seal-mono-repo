import { expect, test } from "./fixtures/test";
import { openPage } from "./fixtures/account-setup";
import {
  PHONES,
  browserWallet,
  checkReview,
  closeButton,
  connectOnShield,
  fundedAccount,
  inReach,
  openReview,
  reviewPanel,
  reviewedActions,
} from "./fixtures/phone-reviews";

/** Back returns to the filled form and stays pinned as the review scrolls. */
for (const action of Object.keys(reviewedActions))
  test(`on a phone the ${action} review's primary action and Back stay in reach and return to the original form`, ({
    page,
    context,
    hasTouch,
  }) => checkReview({ page, context, hasTouch }, action, PHONES));

test("on a phone the Withdraw panel's Review unshielding stays in reach, above the keyboard while one is open", async ({
  page,
  context,
}) => {
  // Back from the review, the panel keeps its amount and address.
  const review = await openReview(page, context, "withdrawal", PHONES[1]);
  await closeButton(review).click();
  const panel = reviewPanel(page, "Unshield");
  const action = panel.getByRole("button", { name: "Review unshielding" });
  await inReach(action, "as the panel opens");
  // Safari and Chrome shrink only the visual viewport for a keyboard: as a 300 px one does.
  const keyboard = 300;
  await panel.getByLabel("Amount to receive").focus();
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
  // On a wide screen the review replaces the ticket in the Swap page's own dock.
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

test("USDC shielding checks sponsorship before settling on wallet gas", async ({
  page,
  context,
}) => {
  await browserWallet(context);
  await fundedAccount(page);
  let release!: () => void;
  const held = new Promise<void>((done) => (release = done));
  await page.route("**/relay/info", async (route) => {
    await held;
    await route.fallback();
  });
  await page.reload();
  await connectOnShield(page);
  const form = page.locator("main form");
  await form.getByLabel("Amount", { exact: true }).fill("10");
  const checking = form.getByRole("button", { name: "Checking relayer…" });
  await expect(checking).toBeDisabled({ timeout: 2000 });
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  release();
  // The fixture declines sponsorship. Only then should the wallet review be offered.
  const quote = page.waitForRequest("**/relay/deposits/quote");
  await form.getByRole("button", { name: "Shield", exact: true }).click();
  await quote;
  const review = page.getByRole("dialog", { name: "Review shielding" });
  await expect(
    review.getByRole("button", { name: "Confirm shielding" }),
  ).toBeVisible();
});

test("USDC shielding can use the wallet when the relayer is offline", async ({
  page,
  context,
}) => {
  await browserWallet(context);
  await fundedAccount(page);
  await page.route("**/relay/info", (route) =>
    route.abort("connectionrefused"),
  );
  await page.reload();
  await connectOnShield(page);
  const form = page.locator("main form");
  await form.getByLabel("Amount", { exact: true }).fill("10");
  await form
    .getByRole("button", { name: "Shield", exact: true })
    .click({ timeout: 5000 });
  const review = page.getByRole("dialog", { name: "Review shielding" });
  await expect(review).toContainText("Estimated by your wallet");
  await expect(
    review.getByRole("button", { name: "Confirm shielding" }),
  ).toBeVisible();
});

test("the desktop Shield review fits its contents after editing the deposit", async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 1632, height: 976 });
  await browserWallet(context);
  await fundedAccount(page);
  await connectOnShield(page);
  const form = page.locator("main form");
  await form.getByLabel("Amount", { exact: true }).fill("10");
  await form.getByRole("button", { name: "Shield", exact: true }).click();
  const review = page.getByRole("dialog", { name: "Review shielding" });
  const confirm = review.getByRole("button", { name: "Confirm shielding" });
  await expect(confirm).toBeVisible();
  await review.getByRole("button", { name: "Close dialog" }).click();

  // The editor and the next review reuse the same dialog.
  const editor = page.getByRole("dialog", { name: "Shield", exact: true });
  await expect(editor.getByLabel("Amount to shield")).toHaveValue("10");
  await editor.getByRole("button", { name: "Advanced" }).click();
  await editor.getByRole("button", { name: "Review shielding" }).click();
  await expect(confirm).toBeVisible();
  await expect
    .poll(() =>
      confirm.evaluate((button) => {
        const panel = button.closest('[role="dialog"]')!;
        const style = getComputedStyle(panel);
        return (
          panel.getBoundingClientRect().bottom -
          button.getBoundingClientRect().bottom -
          parseFloat(style.paddingBottom) -
          parseFloat(style.borderBottomWidth)
        );
      }),
    )
    .toBeCloseTo(0, 0);
});

test("the desktop withdrawal panel shrinks from the fee review to progress", async ({
  page,
}) => {
  await page.route("**/prover.js*", () => {});
  await page.setViewportSize({ width: 1440, height: 1000 });
  await fundedAccount(page);
  await openPage(page, "Shield");
  const card = page.locator(".shield-card");
  await card.getByRole("tab", { name: "Unshield" }).click();
  await card.getByLabel("Amount", { exact: true }).fill("7");
  await card.getByText("Choose a wallet").click();
  await card.getByRole("button", { name: "Another address" }).click();
  await card
    .getByLabel("Wallet address", { exact: true })
    .fill("0x000000000000000000000000000000000000dEaD");
  await card.getByRole("button", { name: "Use", exact: true }).click();
  await card.getByRole("button", { name: "Unshield", exact: true }).click();
  const panel = page.locator(".shield-page .shield-dock .modal:visible");
  const confirm = panel.getByRole("button", { name: "Confirm unshielding" });
  await expect(confirm).toBeVisible();
  const checked = panel.getByRole("checkbox", { name: /^I checked/ });
  if (await checked.count()) await checked.check();
  const reviewHeight = (await panel.boundingBox())!.height;
  await confirm.click();
  await expect(
    panel.getByRole("region", { name: "Transaction progress" }),
  ).toBeVisible();
  await expect
    .poll(() => panel.evaluate((modal) => modal.getBoundingClientRect().height))
    .toBeLessThan(reviewHeight);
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
    page.getByRole("region", { name: "Your transfers", includeHidden: true }),
  ).toBeHidden();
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
  const panel = reviewPanel(page, "Unshield");
  await expect(panel.getByLabel("Amount to receive")).toHaveValue("10");
  await expect(panel).toContainText(/dEaD/i);
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
});
