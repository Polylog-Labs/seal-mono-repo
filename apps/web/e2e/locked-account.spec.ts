import { expect, test } from "./fixtures/test";
import mock from "../test-support/fork-deployment.ts";
import { FIXTURE_PASSWORD } from "./fixtures/account-access";
import {
  accountDock,
  lockedAccount,
  openPage,
  saveLockedAccount,
  shot,
} from "./fixtures/account-setup";
import { installPool } from "./fixtures/seal-pool";

test.beforeEach(async ({ page }) => {
  await installPool(page, mock);
  await saveLockedAccount(page, mock);
  await page.goto("/");
  await expect(lockedAccount(page)).toBeVisible();
});

test("the locked Overview is one centred card that unlocks in place", async ({
  page,
}) => {
  const card = lockedAccount(page);
  const password = card.getByLabel("Device password", { exact: true });
  await expect(password).toBeFocused();
  await password.click();
  await expect(password).toHaveCSS("outline-style", "none");
  await expect(card).toContainText("Test account");
  await expect(card).not.toContainText(/SEAL[ _]/);
  await expect(card.locator(".account-switcher-address")).toHaveCount(0);
  await expect(page.locator(".balance-card, .peace-card")).toHaveCount(0);
  for (const [width, height] of [
    [1440, 900],
    [1021, 720],
    [800, 900],
    [390, 844],
    [320, 568],
  ]) {
    await page.setViewportSize({ width, height });
    const box = (await card.boundingBox())!;
    const area = (await page.locator(".locked-account").boundingBox())!;
    expect(
      Math.abs(box.x + box.width / 2 - (area.x + area.width / 2)),
    ).toBeLessThanOrEqual(1);
    expect(box.width).toBeLessThanOrEqual(440);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);
    await expect(
      card.getByRole("button", { name: "Unlock", exact: true }),
    ).toBeInViewport({ ratio: 1 });
    await shot(page, "locked");
  }

  await page.setViewportSize({ width: 1440, height: 900 });
  await password.fill("not the device password");
  await password.press("Enter");
  await expect(card.getByRole("alert")).toContainText(
    "That password doesn’t open this account",
  );
  // Ready to type over, with the long help closed until it is asked for.
  await expect(password).toBeFocused();
  const help = card.locator(".unlock-help");
  await expect(help.locator("ul")).toBeHidden();
  await help.locator("summary").click();
  await expect(help.locator("ul")).toBeVisible();

  await password.fill(FIXTURE_PASSWORD);
  await password.press("Enter");
  await expect(card).toHaveCount(0, { timeout: 30_000 });
  await expect(page.locator(".balance-card")).toBeVisible();
  await expect(accountDock(page)).toHaveCount(0);
});

test("the locked card opens recovery and signup beside it, and other pages stay reachable", async ({
  page,
}) => {
  const card = lockedAccount(page);
  const dock = accountDock(page);
  for (const [action, title] of [
    ["Use recovery words", "Restore your account"],
    ["Create a new account", "Create your account"],
  ]) {
    await card.getByRole("button", { name: action, exact: true }).click();
    await expect(dock.getByRole("heading", { name: title })).toBeVisible();
    await expect(card).toBeVisible();
    await dock.getByRole("button", { name: "Close dialog" }).click();
    await expect(dock).toHaveCount(0);
  }
  await openPage(page, "Pool");
  await expect(card).toHaveCount(0);
  await expect(dock).toHaveCount(0);
  await openPage(page, "Overview");
  await expect(card).toBeVisible();
});
