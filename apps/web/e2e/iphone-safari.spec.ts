import { devices, expect, test, type Page } from "./fixtures/test";
import mock from "../test-support/fork-deployment.ts";
import { installPool } from "./fixtures/seal-pool";
import {
  accountDock,
  createAccount,
  lockAccount,
  openAccountDock,
  openOverviewDeposit,
  privateAddress,
  unlockAccount,
} from "./fixtures/account-setup";
import { navigateMobile } from "./mobile-navigation";
import { createAndCheckAfterLeaving } from "./fixtures/phone-lifecycle";

/**
 * SEAL on iPhone: WebKit with iPhone emulation (Safari's user agent, touch, a 393 px screen).
 * Run with SEAL_TEST_URL pointing at a dev server; Playwright's WebKit must be installed.
 */
const { defaultBrowserType: _, ...iPhone } = devices["iPhone 15"];
test.use({ ...iPhone, browserName: "webkit" });

/** The shape of a password Safari suggests: three groups of six. */
const SAFARI_PASSWORD = "bexwod-3vYzga-qikgyf";

/** This device's access record (the Argon2id-wrapped vault key), exactly as stored. */
async function accessRecords(page: Page) {
  return page.evaluate(
    () =>
      new Promise<Record<string, string>>((resolve, reject) => {
        const open = indexedDB.open("seal-accounts");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const tx = open.result.transaction("encrypted", "readonly");
          const store = tx.objectStore("encrypted");
          const records: Record<string, string> = {};
          const cursor = store.openCursor();
          cursor.onsuccess = () => {
            const at = cursor.result;
            if (!at) {
              open.result.close();
              return resolve(records);
            }
            if (String(at.key).startsWith("seal:account-access:"))
              records[String(at.key)] = at.value;
            at.continue();
          };
        };
      }),
  );
}

/** Horizontal overflow and editable fields iOS would zoom into (under 16 px). */
async function phoneLayout(page: Page) {
  await page.waitForTimeout(400);
  return page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const small: string[] = [];
    for (const field of Array.from(
      document.querySelectorAll<HTMLElement>("input, textarea, select"),
    )) {
      const input = field as HTMLInputElement;
      if (
        ["hidden", "checkbox", "radio", "range", "file", "color"].includes(
          input.type,
        ) ||
        input.readOnly ||
        input.disabled
      )
        continue;
      const box = field.getBoundingClientRect();
      if (box.width < 2 || box.height < 2) continue;
      const size = parseFloat(getComputedStyle(field).fontSize);
      if (size < 16)
        small.push(
          `${field.tagName.toLowerCase()} "${field.getAttribute("aria-label") ?? field.id}" ${size}px`,
        );
    }
    return {
      overflow:
        Math.max(
          document.documentElement.scrollWidth,
          document.body.scrollWidth,
        ) - width,
      small,
    };
  });
}
async function expectPhoneFit(page: Page, where: string) {
  const layout = await phoneLayout(page);
  expect(
    layout.overflow,
    `${where}: page wider than the screen`,
  ).toBeLessThanOrEqual(0);
  expect(layout.small, `${where}: fields under 16 px`).toEqual([]);
}

test("iPhone: setup accepts the printed code without opening a file picker", async ({
  page,
}) => {
  await installPool(page, mock);
  await createAccount(page, { shots: true });
  await expect(accountDock(page)).toHaveCount(0);
});

test("iPhone: create with a Safari-style password, reload, unlock; the access record never changes", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await installPool(page, mock);
  const { password } = await createAccount(page, {
    password: SAFARI_PASSWORD,
    skipCheck: true,
  });
  const created = await accessRecords(page);
  expect(Object.keys(created)).toHaveLength(1);
  // After the first sync…
  const address = await privateAddress(page);
  expect(await accessRecords(page)).toEqual(created);
  // …and after the account saves something new (here: a contact).
  await page
    .getByRole("button", { name: /^(Shielded transfers|Transfers)$/ })
    .first()
    .click();
  // A contact: someone else's SEAL address, by name.
  const contact = await page.evaluate(async () => {
    const recipient = "/test-support/payment-recipient.ts";
    const files = "/src/files.ts";
    const { paymentRecipient } = await import(/* @vite-ignore */ recipient);
    const { paymentAddress } = await import(/* @vite-ignore */ files);
    return paymentAddress(paymentRecipient());
  });
  const book = page.getByRole("region", { name: "Address book" });
  await book.getByRole("button", { name: "Add contact" }).click();
  const form = book.getByRole("form", { name: "New contact" });
  await form.getByRole("textbox", { name: "SEAL address" }).fill(contact);
  await form.getByRole("textbox", { name: "Name" }).fill("For the laptop");
  await form.getByRole("button", { name: "Save" }).click();
  await expect(
    book.getByRole("listitem").filter({ hasText: "For the laptop" }),
  ).toBeVisible();
  expect(await accessRecords(page)).toEqual(created);
  // In a Safari tab, something new to lose brings a quiet reminder, not a dialog; saving clears it.
  const nudge = page.locator(".backup-nudge");
  await expect(nudge).toContainText("Back up your account file");
  await expect(nudge).toContainText("No backup from this device yet");
  const saved = page.waitForEvent("download");
  await nudge.getByRole("button", { name: "Download", exact: true }).click();
  expect((await saved).suggestedFilename()).toMatch(
    /^seal-account-Account-1-[A-Z][a-z]{2}-\d{1,2}-\d{4}\.json$/,
  );
  await expect(nudge).toHaveCount(0);

  // iOS reloads a background tab: inside the auto-lock delay it reopens by itself…
  await page.reload();
  expect(await privateAddress(page)).toBe(address);
  expect(await accessRecords(page)).toEqual(created);
  // …and once locked, the password opens it again, twice over.
  for (let reload = 0; reload < 2; reload++) {
    await lockAccount(page);
    await page.reload();
    await unlockAccount(page, password);
    expect(await privateAddress(page)).toBe(address);
    expect(await accessRecords(page)).toEqual(created);
  }
});

test("iPhone: a wrong password says what was checked and offers the recovery file at once", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await installPool(page, mock);
  await createAccount(page, { password: SAFARI_PASSWORD, skipCheck: true });
  await lockAccount(page);
  await page.reload();
  const dock = await openAccountDock(page);
  await dock
    .getByLabel("Device password", { exact: true })
    .fill("bexwod-3vYzga-qikgyX");
  await dock.getByRole("button", { name: "Unlock", exact: true }).click();
  await expect(dock.getByRole("alert")).toHaveText(
    "That password doesn’t open this account. Check it and try again.",
  );
  const help = dock.locator(".unlock-help");
  await expect(help).toContainText("You entered 20 characters");
  await expect(help).toContainText("Settings › Passwords");
  await expect(
    dock.getByLabel("Restore from recovery file", { exact: true }),
  ).toBeAttached();
  await expectPhoneFit(page, "unlock after a wrong password");
});

test("iPhone: the recovery check still saves after the download sheet and the file chooser leave the page", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await installPool(page, mock);
  await createAndCheckAfterLeaving(page);
});

test("iPhone: restore from the unlock screen with the file picker, no dragging", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await installPool(page, mock);
  const { file } = await createAccount(page, {
    password: SAFARI_PASSWORD,
    skipCheck: true,
  });
  const address = await privateAddress(page);
  await lockAccount(page);
  await page.reload();
  const dock = await openAccountDock(page);
  await expect(
    dock.getByRole("heading", { name: "Unlock your account" }),
  ).toBeVisible();
  // One tap opens the picker; choosing the file goes straight to the restore steps.
  const chooser = page.waitForEvent("filechooser");
  await dock.getByLabel("Restore from recovery file", { exact: true }).click();
  await (await chooser).setFiles(file);
  const panel = accountDock(page);
  await expect(
    panel.getByRole("heading", { name: "Restore your account" }),
  ).toBeVisible();
  // The picked file is already in place; on a phone the words say tap, not drop.
  await expect(panel.getByText("Choose a different file")).toBeVisible();
  await expect(panel.getByText(/Choose your recovery file/)).toBeVisible();
  await panel.getByRole("button", { name: "Continue", exact: true }).click();
  const fresh = "new pebble saddle compass 1";
  await panel.getByLabel("Device password", { exact: true }).fill(fresh);
  await panel
    .getByLabel("Confirm device password", { exact: true })
    .fill(fresh);
  await expectPhoneFit(page, "restore device password");
  await panel
    .getByRole("button", { name: "Restore account", exact: true })
    .click();
  await expect(panel.getByText(/Restored and merged/)).toBeVisible({
    timeout: 60_000,
  });
  await panel.getByRole("button", { name: "Done", exact: true }).click();
  expect(await privateAddress(page)).toBe(address);
  await lockAccount(page);
  await page.reload();
  await unlockAccount(page, fresh);
  expect(await privateAddress(page)).toBe(address);
});

test("iPhone Safari: a dismissible storage notice instead of the old blocker; none from the Home Screen", async ({
  page,
}) => {
  // Use WebKit's own request. A separate HTTP request bypasses the page policy.
  const [manifestResponse] = await Promise.all([
    page.waitForResponse("**/manifest.webmanifest"),
    installPool(page, mock),
  ]);
  expect(await manifestResponse.json()).toMatchObject({
    short_name: "SEAL",
    display: "standalone",
    start_url: "/",
  });
  await expect(page.getByText("This browser isn’t supported")).toHaveCount(0);
  const notice = page.getByRole("complementary", {
    name: "Browser storage notice",
  });
  await expect(notice).toHaveText(
    /On iPhone, Safari can clear a site’s data after 7 days without a visit\. Add SEAL to your Home Screen/,
  );
  const box = (await notice.boundingBox())!;
  // Four short lines at most (the old red blocker took a third of the screen).
  expect(box.height).toBeLessThan(120);
  await notice
    .getByRole("button", { name: "Add SEAL to your Home Screen" })
    .click();
  await expect(notice.getByRole("list")).toContainText("Add to Home Screen");
  await expect(notice.getByRole("list")).toContainText("its own storage");
  await notice
    .getByRole("button", { name: "Dismiss browser storage notice" })
    .click();
  await expect(notice).toHaveCount(0);
  await page.reload();
  await expect(
    page.getByRole("button", { name: /Unlock|Create account/ }).first(),
  ).toBeVisible();
  await expect(notice).toHaveCount(0);

  // A Home Screen app has its own storage and day counter: no notice at all.
  const home = await page.context().newPage();
  await home.addInitScript(() =>
    Object.defineProperty(Navigator.prototype, "standalone", {
      get: () => true,
    }),
  );
  await home.addInitScript(() => localStorage.clear());
  await installPool(home, mock);
  await expect(
    home.getByRole("button", { name: /Unlock|Create account/ }).first(),
  ).toBeVisible();
  await expect(
    home.getByRole("complementary", { name: "Browser storage notice" }),
  ).toHaveCount(0);

  expect(
    await page.locator('link[rel="apple-touch-icon"]').getAttribute("href"),
  ).toBe("/apple-touch-icon.png");
  expect(
    (await page.request.get("/apple-touch-icon.png")).headers()["content-type"],
  ).toBe("image/png");
  // Pinch zoom stays available.
  expect(
    await page.locator('meta[name="viewport"]').getAttribute("content"),
  ).not.toMatch(/user-scalable=no|maximum-scale/);
});

for (const width of [375, 390])
  test(`iPhone at ${width}px: nothing wider than the screen, no field iOS zooms into`, async ({
    page,
  }) => {
    test.setTimeout(240_000);
    await page.setViewportSize({ width, height: 760 });
    await installPool(page, mock);
    await expectPhoneFit(page, "first visit");
    const start = await openAccountDock(page);
    await expect(
      start.getByRole("heading", { name: "Create your account" }),
    ).toBeVisible();
    await expectPhoneFit(page, "account setup");
    await createAccount(page, {
      opened: true,
      password: SAFARI_PASSWORD,
      skipCheck: true,
    });
    await privateAddress(page);
    // The header keeps the wallet button whole.
    const header = await page.evaluate(() =>
      Array.from(
        document.querySelectorAll<HTMLElement>(
          "header button, header a, .app-topbar button",
        ),
      )
        .map((element) => element.getBoundingClientRect())
        .filter((box) => box.width && box.height)
        .map((box) => [box.left, box.right]),
    );
    for (const [left, right] of header) {
      expect(left).toBeGreaterThanOrEqual(0);
      expect(right).toBeLessThanOrEqual(width);
    }
    await expectPhoneFit(page, "transfers");
    await page.getByRole("tab", { name: "Send", exact: true }).click();
    await expectPhoneFit(page, "send");
    await navigateMobile(page, "Swap");
    await expectPhoneFit(page, "swap");
    await navigateMobile(page, "Overview");
    await expectPhoneFit(page, "overview");
    await page.evaluate(() => scrollTo(0, 0));
    if (width === 390)
      await page.screenshot({
        path: `${process.env.SEAL_IPHONE_SHOTS ?? "test-results"}/iphone-overview-390.png`,
      });
    await openOverviewDeposit(page);
    await expectPhoneFit(page, "deposit");
    await lockAccount(page);
    await page.reload();
    const unlock = await openAccountDock(page);
    await expect(
      unlock.getByRole("heading", { name: "Unlock your account" }),
    ).toBeVisible();
    await expectPhoneFit(page, "unlock");
    if (width === 390)
      await page.screenshot({
        path: `${process.env.SEAL_IPHONE_SHOTS ?? "test-results"}/iphone-unlock-390.png`,
      });
  });
