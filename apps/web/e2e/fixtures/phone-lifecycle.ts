import { expect, type Page } from "@playwright/test";
import { accountDock, DEVICE_PASSWORD, openAccountDock } from "./account-setup";

/**
 * What a phone browser can report while its download sheet or file chooser is up: the page is
 * hidden and left (`pagehide`, kept in the back/forward cache), then shown again. The app closes
 * the account on `pagehide` and opens it again on `pageshow` (use-account-access.ts).
 */
export async function leaveAndReturn(page: Page) {
  await page.evaluate(async () => {
    const visible = (shown: boolean) => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => (shown ? "visible" : "hidden"),
      });
      Object.defineProperty(document, "hidden", {
        configurable: true,
        get: () => !shown,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    };
    window.dispatchEvent(new Event("blur"));
    visible(false);
    window.dispatchEvent(
      new PageTransitionEvent("pagehide", { persisted: true }),
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    window.dispatchEvent(
      new PageTransitionEvent("pageshow", { persisted: true }),
    );
    visible(true);
    window.dispatchEvent(new Event("focus"));
  });
}

/**
 * The page is left the moment a download starts, as a phone's download sheet can do, and shown
 * again shortly after: the account closes while the app records that the file was saved.
 */
async function leaveWhenDownloading(page: Page) {
  await page.evaluate(() => {
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
      click.call(this);
      if (!this.download) return;
      HTMLAnchorElement.prototype.click = click;
      window.dispatchEvent(
        new PageTransitionEvent("pagehide", { persisted: true }),
      );
      setTimeout(() => {
        window.dispatchEvent(
          new PageTransitionEvent("pageshow", { persisted: true }),
        );
        window.dispatchEvent(new Event("focus"));
      }, 300);
    };
  });
}

/**
 * Creates an account on a phone and checks its recovery file, with the page left and shown again
 * between saving the file and choosing it, as a download sheet and a file chooser can do. The
 * check saves through the account as it opened again, never the session that closed. With
 * `duringSave`, the page is also left the moment the download starts.
 */
export async function createAndCheckAfterLeaving(
  page: Page,
  { duringSave = false }: { duringSave?: boolean } = {},
) {
  const dock = await openAccountDock(page);
  const start = dock.getByRole("button", { name: /Create a new account/ });
  if (await start.isVisible()) await start.click();
  const create = accountDock(page);
  await create
    .getByLabel("Device password", { exact: true })
    .fill(DEVICE_PASSWORD);
  await create
    .getByLabel("Confirm device password", { exact: true })
    .fill(DEVICE_PASSWORD);
  await create
    .getByRole("button", { name: "Create account", exact: true })
    .click();
  const downloaded = page.waitForEvent("download");
  if (duringSave) await leaveWhenDownloading(page);
  await create
    .getByRole("button", { name: "Save recovery file", exact: true })
    .click();
  const file = (await (await downloaded).path())!;
  await expect(create).not.toContainText("locked");
  await leaveAndReturn(page);
  await expect(
    create.getByRole("heading", { name: "Check your recovery file" }),
  ).toBeVisible();
  await create
    .getByRole("button", { name: "No code? Choose a recovery file" })
    .click();
  // A tap opens the chooser; the page is left again while it is up.
  const chooser = page.waitForEvent("filechooser");
  await create.getByLabel("Your recovery file", { exact: true }).click();
  await leaveAndReturn(page);
  await (await chooser).setFiles(file);
  await create
    .getByRole("button", { name: "Check recovery file", exact: true })
    .click();
  await expect(
    create.getByRole("heading", { name: "Keep an offline copy" }),
  ).toBeVisible({ timeout: 30_000 });
  await create.getByRole("button", { name: "Done", exact: true }).click();
  await expect(accountDock(page)).toHaveCount(0, { timeout: 30_000 });
}
