import { expect, test } from "./fixtures/test";
import config from "../test-support/fork-deployment.ts";
import { FIXTURE_PASSWORD } from "./fixtures/account-access";
import { unlockAccount } from "./fixtures/account-setup";
import { installPool, rpcUrl } from "./fixtures/seal-pool";
import { navigateMobile } from "./mobile-navigation";
test("transfer confirmation saves contacts in the encrypted account and restores them in the address book", async ({
  page,
}) => {
  await page.goto("/sandbox");
  await expect(page.locator(".app-shell")).toBeVisible();
  await page.evaluate(async () => {
    const path = "/e2e/fixtures/account-contacts.tsx";
    const fixture = await import(/* @vite-ignore */ path);
    (window as any).contactTest = await fixture.mountAccountContacts();
  });
  await expect(
    page.getByRole("heading", { name: "Transfer complete" }),
  ).toBeVisible();
  await expect(page.getByLabel("Completed transfer")).toContainText(
    "123.456789 USDC",
  );
  await expect(page.getByLabel("Completed transfer")).toContainText(
    /SEAL [0-9a-f]{4}…[0-9a-f]{4}/,
  );
  // Measure once the dock has slid in.
  await page
    .locator(".side-dock")
    .evaluate((dock) =>
      Promise.all(dock.getAnimations().map((animation) => animation.finished)),
    );
  const before = await page.getByRole("dialog").boundingBox();
  await page.getByRole("button", { name: "Add address to contacts" }).click();
  await page.getByLabel("Contact name").fill("Alex");
  await page.getByRole("button", { name: "Save contact", exact: true }).click();
  await expect(page.getByLabel("Completed transfer")).toContainText("Alex");
  // Docked panels size to their content: naming the contact adds its line
  // below the amount, but the panel stays in place at the dock's width.
  const after = await page.getByRole("dialog").boundingBox();
  expect({ x: after!.x, y: after!.y, width: after!.width }).toEqual({
    x: before!.x,
    y: before!.y,
    width: before!.width,
  });
  const encrypted = await page.evaluate(() =>
    (window as any).contactTest.encrypted(),
  );
  expect(encrypted).not.toContain("Alex");
  expect(encrypted).toContain('"format":"seal-account-vault"');
  await page.evaluate(() => (window as any).contactTest.restore());
  await expect(page.locator(".contact-list")).toContainText("Alex");
  await page
    .locator(".contact-list")
    .getByRole("button", { name: "Remove", exact: true })
    .click();
  await expect(page.locator(".contact-list li")).toHaveCount(0);
  await page.evaluate(() => (window as any).contactTest.restore());
  await expect(page.locator(".contact-list li")).toHaveCount(0);
});

test("Transfers lets an account copy, name and reuse a recent recipient on mobile", async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.route("https://**/*", (route) => route.abort());
  await installPool(page, config);
  const unlock = () =>
    unlockAccount(
      page,
      FIXTURE_PASSWORD,
      page
        .getByRole("banner")
        .getByRole("button", { name: "Unlock", exact: true }),
    );
  const address = await page.evaluate(
    async (deployment) => {
      const path = "/e2e/fixtures/activity-account.ts";
      const { activityAccountFixture } = await import(/* @vite-ignore */ path);
      // The payment's commitment is a 32-byte digest, as the account file stores it.
      return activityAccountFixture(
        deployment,
        `0x${"31".repeat(32)}`,
        `0x${"12".repeat(32)}`,
      );
    },
    { ...config, rpcUrl },
  );
  await page.reload();
  await unlock();
  await navigateMobile(page, "Shielded transfers");

  const book = page.getByRole("region", { name: "Address book" });
  const row = book.getByRole("listitem");
  await expect(row).toHaveCount(1);
  await row.getByRole("button", { name: "Copy address" }).click();
  await expect(row.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    address,
  );
  await row.getByRole("button", { name: "Add address to contacts" }).click();
  await row.getByRole("textbox", { name: "Contact name" }).fill("Alex");
  await row.getByRole("button", { name: "Save contact" }).click();
  await row.getByRole("button", { name: /^Alex/ }).click();
  await expect(page.locator(".transfer-recipient-chosen")).toContainText(
    "Alex",
  );
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
    .toBe(390);

  await page.reload();
  await expect(
    page.getByRole("navigation", { name: "Mobile navigation" }),
  ).toBeVisible({ timeout: 60_000 });
  await navigateMobile(page, "Shielded transfers");
  await expect(book.getByRole("button", { name: /^Alex/ })).toBeVisible();
  if (process.env.SEAL_UX_SHOTS) {
    await book.scrollIntoViewIfNeeded();
    await page.screenshot({
      path: `${process.env.SEAL_UX_SHOTS}/address-book-mobile.png`,
    });
  }
});
