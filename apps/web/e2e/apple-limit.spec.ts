import { expect, test, type Page } from "./fixtures/test";
import { mockAppleBridge } from "./fixtures/apple-bridge";
import { openPage, shot } from "./fixtures/account-setup";
import { fundedAccount } from "./fixtures/phone-reviews";

test.beforeEach(async ({ page }, info) => {
  if (info.project.name !== "Safari") await mockAppleBridge(page);
});

async function reviewLimit(page: Page, committed: boolean) {
  await fundedAccount(page, { openOrder: committed });
  await openPage(page, "Swap");
  const ticket = page.locator(".swap-page-ticket");
  await ticket.getByRole("button", { name: "Limit", exact: true }).click();
  await ticket.getByLabel("Swap amount", { exact: true }).fill("10");
  await ticket.getByLabel("Buy amount (minimum receive)").fill("9.9");
  await ticket.getByRole("button", { name: "Review limit order" }).click();
  const review = page.getByRole("dialog", { name: "Review limit order" });
  await expect(review).toBeVisible();
  return { ticket, review };
}

test("a wallet-free limit order shows the full hold and reaches the proof", async ({
  page,
}, info) => {
  // Pause before proving. This local fixture never submits an order.
  await page.route("**/prover/*/stark-prover.js", () => {});
  const { ticket, review } = await reviewLimit(page, true);
  await expect(review).toContainText("This limit order holds 25 USDC");
  await expect(review).toContainText("Still spendable");
  await expect(review).not.toContainText(/Split first|2 private proofs/);
  await shot(page, info.project.name + "-LimitHold");
  const action = info.project.name === "macOS" ? ticket : review;
  await action.getByRole("button", { name: "Place limit order" }).click();
  await expect(
    page
      .getByRole("dialog", { name: "Placing limit order" })
      .getByRole("progressbar", { name: "Estimated proof progress" }),
  ).toBeVisible();
});

test("a fresh limit order opens the wallet picker before any attempt to place it @app", async ({
  page,
}, info) => {
  const { ticket, review } = await reviewLimit(page, false);
  await expect(review).toContainText("funds that just arrived");
  await expect(
    page.getByRole("button", { name: "Place limit order" }),
  ).toHaveCount(0);
  await shot(page, info.project.name + "-LimitConnect");
  const action = info.project.name === "macOS" ? ticket : review;
  await action.getByRole("button", { name: "Connect wallet" }).click();
  const picker = page.getByRole("dialog", { name: "Connect wallet" });
  await expect(picker).toBeVisible();
  await picker.getByRole("button", { name: /^(Back|Close dialog)$/ }).click();
  await expect(ticket.getByLabel("Swap amount", { exact: true })).toHaveValue(
    "10",
  );
  await expect(ticket.getByLabel("Buy amount (minimum receive)")).toHaveValue(
    "9.9",
  );
});
