import { devices, expect, test, type Page } from "./fixtures/test";
import mock from "../test-support/fork-deployment.ts";
import { installPool } from "./fixtures/seal-pool";
import {
  accountDock,
  DEVICE_PASSWORD,
  openAccountDock,
  privateAddress,
  recoveryWords,
  setupCode,
} from "./fixtures/account-setup";
import { createAndCheckAfterLeaving } from "./fixtures/phone-lifecycle";

/**
 * Android Chrome on a phone, driven by taps. The account specs hand the recovery file straight
 * to the input; here a finger finds it, or the words are typed, and Copy is pressed the way a
 * person does, including in a browser where nothing can copy.
 */
const { defaultBrowserType: _, ...phone } = devices["Pixel 7"];
test.use({
  ...phone,
  browserName: "chromium",
  permissions: ["clipboard-read", "clipboard-write"],
});

/** Create an account and stop at "Check your recovery file". Returns the saved file. */
async function toCheckStep(page: Page) {
  // Headless Chromium has no share sheet; a phone's Chrome does.
  await page.addInitScript(() => {
    navigator.share ??= () => Promise.resolve();
  });
  await installPool(page, mock);
  const dock = await openAccountDock(page);
  const start = dock.getByRole("button", { name: /Create a new account/ });
  if (await start.isVisible()) await start.tap();
  const create = accountDock(page);
  await create
    .getByLabel("Device password", { exact: true })
    .fill(DEVICE_PASSWORD);
  await create
    .getByLabel("Confirm device password", { exact: true })
    .fill(DEVICE_PASSWORD);
  await create
    .getByRole("button", { name: "Create account", exact: true })
    .tap();
  const downloaded = page.waitForEvent("download");
  await create
    .getByRole("button", { name: "Save recovery file", exact: true })
    .tap({ timeout: 60_000 });
  const file = (await (await downloaded).path())!;
  await expect(
    create.getByRole("heading", { name: "Check your recovery file" }),
  ).toBeVisible();
  return { create, file };
}

async function finishCheck(page: Page) {
  const create = accountDock(page);
  await create
    .getByRole("button", { name: "Check recovery file", exact: true })
    .tap();
  await expect(
    create.getByRole("heading", { name: "Keep an offline copy" }),
  ).toBeVisible({ timeout: 30_000 });
  await create.getByRole("button", { name: "Done", exact: true }).tap();
  await expect(accountDock(page)).toHaveCount(0, { timeout: 30_000 });
}

test("phone: missing the first download leaves a retry and a local code check", async ({
  page,
}) => {
  await page.addInitScript(() => {
    document.addEventListener(
      "click",
      (event) => {
        const link = event.target;
        if (link instanceof HTMLAnchorElement && link.download.endsWith(".pdf"))
          document.documentElement.dataset.pdfTarget = [
            link.target,
            link.rel,
          ].join(" ");
      },
      true,
    );
  });
  const { create } = await toCheckStep(page);
  await expect(page.locator("html")).toHaveAttribute(
    "data-pdf-target",
    "_blank noopener noreferrer",
  );
  await expect(
    create.getByRole("button", { name: /Download again/ }),
  ).toBeEnabled();
  await expect(create.getByText(/Saved as/)).toHaveCount(0);
  await expect(create.getByText("Saved files are in Downloads.")).toBeVisible();
  const [retry] = await Promise.all([
    page.waitForEvent("download"),
    create.getByRole("button", { name: /Download again/ }).tap(),
  ]);
  await create
    .getByLabel("Setup code", { exact: true })
    .fill(await setupCode((await retry.path())!));
  await finishCheck(page);
});

test("phone: the recovery check still saves after the download sheet and the file chooser leave the page", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await installPool(page, mock);
  await createAndCheckAfterLeaving(page);
});

test("phone: leaving the page while the recovery file downloads keeps the save", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await installPool(page, mock);
  await createAndCheckAfterLeaving(page, { duringSave: true });
});

test("phone: a chosen file waits for this account to reopen before the check", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const { create, file } = await toCheckStep(page);
  const check = create.getByRole("button", {
    name: "Check recovery file",
    exact: true,
  });
  await create
    .getByRole("button", { name: "No code? Choose a recovery file" })
    .tap();
  const chooser = page.waitForEvent("filechooser");
  await create.locator(".file-picker").tap();
  await page.evaluate(() => {
    window.dispatchEvent(
      new PageTransitionEvent("pagehide", { persisted: true }),
    );
  });
  await (await chooser).setFiles(file);
  await expect(create.locator(".file-picker")).toContainText(
    "Choose a different file",
  );
  // The file is selected, but the closed session cannot save its verification.
  await expect(check).toBeDisabled();
  await check.evaluate((button) =>
    (button as HTMLButtonElement).form!.requestSubmit(),
  );
  await page.evaluate(() => {
    window.dispatchEvent(
      new PageTransitionEvent("pageshow", { persisted: true }),
    );
  });
  await expect(check).toBeEnabled({ timeout: 30_000 });
  await expect(create.getByRole("alert")).toHaveCount(0);
  await finishCheck(page);
});

test("phone: a tap on the recovery file opens the file chooser, and the words work too", async ({
  page,
}) => {
  const { create, file } = await toCheckStep(page);
  await create
    .getByRole("button", { name: "No code? Choose a recovery file" })
    .tap();
  // Nothing on a phone says to drop a file.
  await expect(create).not.toContainText("Drop");
  await expect(create.locator(".file-picker")).toContainText(
    "Tap to choose it from your files",
  );
  await expect(create).toContainText("Saved files are in Downloads.");
  const chooser = page.waitForEvent("filechooser");
  await create.locator(".file-picker").tap();
  await (await chooser).setFiles(file);
  await expect(create.locator(".file-picker")).toContainText(
    "Choose a different file",
  );

  // A phone that can't reach the file: the 24 words from it pass the check instead.
  await create.getByRole("button", { name: "Type the words instead" }).tap();
  const words = create.getByLabel("Your 24 recovery words, in order");
  await words.fill("abandon ".repeat(23) + "art");
  await create
    .getByRole("button", { name: "Check recovery file", exact: true })
    .tap();
  await expect(create.getByRole("alert").first()).toContainText(
    "Those words belong to a different account.",
  );
  await words.fill(await recoveryWords(file));
  await finishCheck(page);
});

test("phone: Copy my address copies it, and shows it to copy by hand where nothing can", async ({
  page,
}) => {
  await toCheckStep(page);
  await accountDock(page)
    .getByRole("button", { name: /Do this later/ })
    .first()
    .tap();
  await expect(accountDock(page)).toHaveCount(0, { timeout: 30_000 });
  const address = await privateAddress(page);
  const row = page.locator(".transfer-receive-address");
  await row.getByRole("button", { name: "Copy my address" }).tap();
  await expect(row.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    address,
  );
  // The phone's share sheet sits beside it.
  await expect(row.getByRole("button", { name: "Share" })).toBeVisible();

  // A browser whose Clipboard API never answers and whose selection copy fails.
  await page.evaluate(() => {
    navigator.clipboard.writeText = () => new Promise(() => {});
    document.execCommand = () => false;
  });
  await row.getByRole("button", { name: "Copy my address" }).tap();
  const manual = row.getByRole("textbox", { name: "Copy my address" });
  await expect(manual).toHaveValue(address, { timeout: 5_000 });
  await expect(manual).toBeFocused();
  await expect(row).toContainText("Press and hold the text, then choose Copy.");
});
