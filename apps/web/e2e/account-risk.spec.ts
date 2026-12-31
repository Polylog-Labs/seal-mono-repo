import base from "../../../config/base/mainnet-config.json" with { type: "json" };
import ethereum from "../../../config/ethereum/mainnet-config.json" with { type: "json" };
import sepolia, { forkDeployment } from "../test-support/fork-deployment.ts";
import {
  accountDock,
  accountRestore,
  accountSignup,
} from "./fixtures/account-setup";
import { installPool } from "./fixtures/seal-pool";
import { expect, test } from "./fixtures/test";

for (const deployment of [ethereum, base]) {
  test(`Chain ${deployment.chainId} asks for beta consent before creating an account`, async ({
    page,
  }) => {
    await installPool(page, forkDeployment(deployment));
    const warning = page.getByRole("dialog", { name: "SEAL is in beta" });
    const creation = page.getByRole("heading", { name: "Create your account" });
    await accountSignup(page).click();
    await expect(warning).toContainText(
      "SEAL is early-stage experimental software.",
    );
    await expect(warning).toContainText(
      "Smart contracts may have bugs. Use SEAL at your own risk.",
    );
    await expect(warning).not.toContainText(
      /lose all|reimburse|without warranty/i,
    );
    await expect(creation).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(accountDock(page)).toHaveCount(0);
    await accountSignup(page).click();
    await warning.getByRole("button", { name: "I understand" }).click();
    await expect(warning).toHaveCount(0);
    await expect(creation).toBeVisible();
    await page.keyboard.press("Escape");
    await accountRestore(page).click();
    await expect(accountDock(page)).toBeVisible();
    await expect(warning).toHaveCount(0);
  });
}

test("Sepolia opens account creation directly", async ({ page }) => {
  await installPool(page, sepolia);
  await accountSignup(page).click();
  await expect(
    page.getByRole("heading", { name: "Create your account" }),
  ).toBeVisible();
});
