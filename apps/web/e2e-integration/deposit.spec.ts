import { expect, test } from "@playwright/test";
import { openFundedAccount } from "./fixtures/app";
import { token, units } from "./fixtures/environment";

test("Shield page: the wallet's balances order the assets, and follow a deposit", async ({
  page,
  context,
}) => {
  const { wallet, problems } = await openFundedAccount(page, context, {
    tokens: { USDC: "1000", DAI: "20" },
  });
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("button", { name: "Shield", exact: true })
    .click();
  const card = page.locator(".shield-card");
  // The page has a dock of its own, beside the empty one every page has.
  const panel = page.locator(".shield-dock");
  await expect(card).toContainText(/Wallet: (?:\$1,000\.00|1,000 USDC)/);
  await card.getByRole("button", { name: "Shield asset" }).click();
  const listbox = page.getByRole("listbox", { name: "Shield asset" });
  await expect(
    listbox.locator(".token-select-balance strong").first(),
  ).toHaveText("1,000 USDC");
  const listedBalances = listbox.locator(".token-select-balance strong");
  await expect(listedBalances.nth(1)).toHaveText("20 DAI");
  for (const balance of (await listedBalances.allTextContents()).slice(2))
    expect(balance).toMatch(/^0 /);
  await listbox.getByRole("option", { name: /^USDC/ }).click();
  await card.getByRole("textbox", { name: "Amount" }).fill("1001");
  await expect(card).toContainText("More than your wallet balance.");
  await card.getByRole("textbox", { name: "Amount" }).fill("100");
  await card.locator(".shield-cta").click();
  const review = panel.getByRole("dialog", { name: "Review shielding" });
  await review
    .getByRole("button", { name: "Sign and shield" })
    .click({ timeout: 60_000 });
  await expect(panel).toContainText("Shielding complete", {
    timeout: 180_000,
  });
  expect(await token("USDC").balanceOf(wallet.address)).toBe(
    units("USDC", "900"),
  );
  await expect(card).toContainText(/Wallet: (?:\$900\.00|900 USDC)/);
  expect(problems).toEqual([]);
});
