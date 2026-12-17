import { expect, test, type Page } from "./fixtures/test";
import { readFile } from "node:fs/promises";
import mock from "../test-support/fork-deployment.ts";
import { installPool, rpcUrl } from "./fixtures/seal-pool";
import { fundedSealPool } from "./fixtures/funded-pool";
import { FIXTURE_PASSWORD } from "./fixtures/account-access";
import { navigateMobile } from "./mobile-navigation";
import {
  accountDock,
  createAccount,
  privateAddress,
  shot,
  unlockAccount,
} from "./fixtures/account-setup";

/**
 * Several SEAL accounts on one device, each with its own words and file, and one device password
 * for all of them. The overview's header switches between them without asking for it again.
 */

const DEVICE = "one cobalt harbor ledger";

const header = (page: Page) =>
  page.locator(".balance-card .account-switcher-trigger");
const headerAddress = (page: Page) =>
  page.locator(".balance-card .account-switcher-address span[title]");
const switcher = (page: Page) =>
  page.getByRole("dialog", { name: "Accounts on this device" });
const rows = (page: Page) =>
  switcher(page).locator(".account-switcher-account");

async function openSwitcher(page: Page) {
  if (!(await switcher(page).isVisible())) await header(page).click();
  await expect(switcher(page)).toBeVisible();
  return switcher(page);
}
async function go(page: Page, name: string) {
  const width = page.viewportSize()?.width ?? 1440;
  if (width <= 760) return navigateMobile(page, name);
  if (name === "Settings")
    return page
      .getByRole("button", { name: "Settings", exact: true })
      .first()
      .click();
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("button", { name, exact: true })
    .click();
}
/** The main address from Receive, and the identicon Receive draws for it. */
async function mainAddress(page: Page) {
  const address = await privateAddress(page);
  const avatar = await page
    .locator(".transfer-receive-address svg.address-avatar")
    .first()
    .innerHTML();
  await go(page, "Overview");
  return { address, avatar };
}
/** Switches from the switcher: the account opens at once, nothing to type. */
async function switchTo(page: Page, name: string) {
  const panel = await openSwitcher(page);
  await panel.getByRole("button", { name: new RegExp(`^${name}`) }).click();
  await expect(switcher(page)).toHaveCount(0);
  await expect(header(page)).toHaveText(name, { timeout: 30_000 });
  await expect(accountDock(page)).toHaveCount(0);
}

for (const width of [1440, 390])
  test(`one device keeps several separate accounts at ${width}px`, async ({
    page,
  }) => {
    test.setTimeout(420_000);
    await page.setViewportSize({ width, height: width < 600 ? 844 : 1000 });
    await page.route("https://**/*", (route) => route.abort());
    await installPool(page, mock);

    // The first account, as anyone makes it.
    await createAccount(page, { password: DEVICE });
    await expect(header(page)).toHaveText("Account 1");
    const first = await mainAddress(page);
    // The header's picture is the main address's identicon, and its address is that address.
    await expect(headerAddress(page)).toHaveAttribute("title", first.address);
    expect(
      await page
        .locator(".balance-card .card-account-avatar svg.address-avatar")
        .innerHTML(),
    ).toBe(first.avatar);
    await page.evaluate(() => window.scrollTo(0, 0));
    await shot(page, "accounts-1-header");

    // A second one, through the switcher: new words, and the device password it shares, so
    // nothing to type.
    let panel = await openSwitcher(page);
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page).first()).toHaveAttribute("aria-current", "true");
    // Hovering a row lights it up as one piece, its ⋮ included.
    await rows(page).first().hover();
    const row = panel.locator(".account-switcher-item").first();
    const transparent = "rgba(0, 0, 0, 0)";
    await expect(row).not.toHaveCSS("background-color", transparent);
    await expect(rows(page).first()).toHaveCSS("background-color", transparent);
    await expect(row.locator(".account-switcher-more")).toHaveCSS(
      "background-color",
      transparent,
    );
    await panel.getByRole("button", { name: "Create a new account" }).click();
    await expect(switcher(page)).toHaveCount(0);
    const dock = accountDock(page);
    await expect(
      dock.getByText("Your device password will unlock this account."),
    ).toBeVisible();
    await expect(
      dock.getByLabel("Device password", { exact: true }),
    ).toHaveCount(0);
    await createAccount(page, { opened: true });
    await expect(header(page)).toHaveText("Account 2");
    const second = await mainAddress(page);
    expect(second.address).not.toBe(first.address);
    await expect(headerAddress(page)).toHaveAttribute("title", second.address);

    // Both listed, the open one checked, each with its own picture.
    panel = await openSwitcher(page);
    await expect(rows(page)).toHaveCount(2);
    await expect(rows(page).nth(0)).toContainText("Account 1");
    await expect(rows(page).nth(1)).toContainText("Account 2");
    await expect(rows(page).nth(1)).toHaveAttribute("aria-current", "true");
    const avatars = rows(page).locator("svg.address-avatar");
    expect(await avatars.nth(0).innerHTML()).toBe(first.avatar);
    expect(await avatars.nth(1).innerHTML()).toBe(second.avatar);
    expect(first.avatar).not.toBe(second.avatar);
    // On a phone the list fits the screen.
    const box = (await panel.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    await shot(page, "accounts-2-switcher");
    // Escape closes it and returns to the name.
    await page.keyboard.press("Escape");
    await expect(switcher(page)).toHaveCount(0);
    await expect(header(page)).toBeFocused();
    // From the keyboard: the arrow opens it on the open account, and moves through it.
    await page.keyboard.press("ArrowDown");
    await expect(rows(page).nth(1)).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(
      switcher(page).getByRole("button", { name: "Options for Account 2" }),
    ).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    await expect(
      switcher(page).getByRole("button", { name: "Options for Account 1" }),
    ).toBeFocused();
    // A click outside closes it too.
    await page.mouse.click(width - 4, 700);
    await expect(switcher(page)).toHaveCount(0);

    // Transfers → Send offers the other account, never the open one.
    await go(page, "Shielded transfers");
    const yours = page.getByRole("group", { name: "Your accounts" });
    await expect(yours.getByRole("button")).toHaveText(["Account 1"]);
    await shot(page, "accounts-3-yours");
    await yours.getByRole("button", { name: "Account 1" }).click();
    await expect(page.locator(".transfer-recipient-chosen")).toContainText(
      "Account 1",
    );
    await shot(page, "accounts-3-transfers");
    await go(page, "Overview");

    // Back to the first: no password, it opens at once.
    await switchTo(page, "Account 1");
    await shot(page, "accounts-4-switch");
    await expect(headerAddress(page)).toHaveAttribute("title", first.address);
    // The overview reads the first account now: its own address in Receive.
    expect((await mainAddress(page)).address).toBe(first.address);

    // Rename: inline, and everywhere at once.
    panel = await openSwitcher(page);
    await panel.getByRole("button", { name: "Options for Account 1" }).click();
    await panel.getByRole("button", { name: "Rename", exact: true }).click();
    const name = panel.getByRole("textbox", { name: "Account name" });
    await expect(name).toHaveValue("Account 1");
    await expect(name).toHaveAttribute("maxlength", "40");
    await name.fill("Rainy day");
    await shot(page, "accounts-5-rename");
    await name.press("Enter");
    await expect(rows(page).nth(0)).toContainText("Rainy day");
    await expect(header(page)).toHaveText("Rainy day");

    // The open account's file downloads from its menu; another's waits until it is open.
    await panel.getByRole("button", { name: "Options for Account 2" }).click();
    await expect(
      panel.getByRole("button", { name: "Open it to download its file" }),
    ).toBeDisabled();
    await panel.getByRole("button", { name: "Options for Rainy day" }).click();
    const downloaded = page.waitForEvent("download");
    await panel
      .getByRole("button", { name: "Download account file", exact: true })
      .click();
    const download = await downloaded;
    expect(download.suggestedFilename()).toMatch(
      /^seal-account-Rainy-day-[A-Z][a-z]{2}-\d{1,2}-\d{4}\.json$/,
    );
    const file = JSON.parse(await readFile((await download.path())!, "utf8"));
    expect(JSON.stringify(file)).not.toContain(DEVICE);
    await expect(panel.getByRole("status")).toHaveText("Account file saved.");
    await page.keyboard.press("Escape");

    await go(page, "Settings");
    const settings = page.getByRole("region", { name: "Account and backup" });
    await expect(settings.locator(".account-identity")).toContainText(
      "Rainy day",
    );
    await expect(settings).toContainText(
      "Closes Rainy day at once, in every SEAL tab.",
    );
    await settings.locator(".account-identity").scrollIntoViewIfNeeded();
    await shot(page, "accounts-6-settings");
    // The balance identifies the account. Desktop has one action in the unlock card.
    await settings.getByRole("button", { name: "Lock", exact: true }).click();
    await expect(settings).toContainText("Account locked");
    await go(page, "Overview");
    await expect(header(page)).toHaveText("Rainy day");
    await expect(
      page.getByRole("button", { name: "Unlock account", exact: true }),
    ).toBeVisible();
    if (width > 760) {
      await expect(page.locator(".topnav-deposit")).toHaveCount(0);
      await expect(
        page.locator(".balance-card .card-account-avatar svg.address-avatar"),
      ).toBeVisible();
    } else {
      await expect(page.locator(".topnav-deposit")).toHaveAttribute(
        "title",
        "Unlock Rainy day",
      );
      await expect(
        page.locator(".topnav-deposit .account-avatar svg.address-avatar"),
      ).toBeVisible();
    }
    // Locked, the switcher opens the unlock for the account picked.
    panel = await openSwitcher(page);
    await expect(rows(page).first()).not.toHaveAttribute("aria-current");
    await panel.getByRole("button", { name: /^Rainy day/ }).click();
    const unlock = accountDock(page);
    await expect(
      unlock.getByRole("heading", { name: "Unlock your account" }),
    ).toBeVisible();
    const picker = unlock.getByRole("group", { name: "Account" });
    await expect(picker.locator("label")).toHaveCount(2);
    await expect(picker.getByLabel(/Rainy day/)).toBeChecked();
    await expect(picker.getByLabel(/Account 2/)).not.toBeChecked();
    await expect(picker.locator(".address-avatar")).toHaveCount(2);
    await shot(page, "accounts-7-unlock");
    await unlock.getByLabel("Device password", { exact: true }).fill(DEVICE);
    await unlock.getByRole("button", { name: "Unlock", exact: true }).click();
    await expect(accountDock(page)).toHaveCount(0, { timeout: 30_000 });
    await expect(header(page)).toHaveText("Rainy day");
    // That one unlock opened both: switching asks nothing, either way.
    await switchTo(page, "Account 2");
    await switchTo(page, "Rainy day");

    // Remove from this device: it asks first, and the account's words bring it back.
    panel = await openSwitcher(page);
    await panel.getByRole("button", { name: "Options for Account 2" }).click();
    await panel
      .getByRole("button", { name: "Remove from this device" })
      .click();
    const confirm = panel.getByRole("group", {
      name: "Remove Account 2 from this device",
    });
    await expect(confirm.getByRole("alert")).toContainText(
      "Its 24 recovery words or recovery file bring it back on any device",
    );
    const remove = confirm.getByRole("button", { name: "Remove", exact: true });
    await expect(remove).toBeDisabled();
    await shot(page, "accounts-8-remove");
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await expect(confirm).toHaveCount(0);
    await expect(rows(page)).toHaveCount(2);
    await panel.getByRole("button", { name: "Options for Account 2" }).click();
    await panel
      .getByRole("button", { name: "Remove from this device" })
      .click();
    await confirm
      .getByLabel("I have this account’s recovery words or recovery file.")
      .check();
    // The open account's remembered key is enough to switch, never enough to remove.
    await expect(remove).toBeDisabled();
    const password = confirm.getByLabel("Device password", { exact: true });
    await password.fill("not the device password");
    await remove.click();
    await expect(confirm.locator(".clear-account-error")).toContainText(
      "That password doesn’t open this account",
    );
    await expect(rows(page)).toHaveCount(2);
    await expect(header(page)).toHaveText("Rainy day");
    await expect(password).toHaveValue("");
    await expect(remove).toBeDisabled();
    await password.fill(DEVICE);
    await remove.click();
    await expect(panel.getByRole("status")).toHaveText(
      "Account 2 removed from this device.",
    );
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page).first()).toContainText("Rainy day");
    await page.keyboard.press("Escape");
    // No other account left to pay.
    await go(page, "Shielded transfers");
    await expect(
      page.getByRole("group", { name: "Your accounts" }),
    ).toHaveCount(0);
  });

test("switching accounts shows each one's own balance and address", async ({
  page,
}) => {
  test.setTimeout(300_000);
  const usdc = mock.walletDeployment.positions.find(
    (p) => p.symbol === "USDC" && p.mode === "idle",
  )!;
  await page.route("**/api/market?kind=prices", (route) =>
    route.fulfill({
      json: { quotes: { USDC: { usd: 1, updatedAt: Date.now() } } },
    }),
  );
  await page.route("https://data-api.binance.vision/**", (route) =>
    route.abort(),
  );
  await installPool(page, mock);
  // "Test account" holds 25 USDC in one saved note.
  const commitment = await page.evaluate(
    async ({ config, position }) => {
      const path = "/e2e/fixtures/funded-account.ts";
      const { fundedAccountFixture } = await import(/* @vite-ignore */ path);
      return fundedAccountFixture(config, position, "25000000");
    },
    { config: { ...mock, rpcUrl }, position: usdc.id },
  );
  await fundedSealPool(page, mock, BigInt(commitment));
  await page.reload();
  await unlockAccount(page, FIXTURE_PASSWORD);
  const balance = page.getByTestId("private-balance");
  await expect(balance).toHaveText(/^\$25\.00/);
  await expect(header(page)).toHaveText("Test account");
  const funded = await mainAddress(page);

  // A new, empty account takes the tab: its own balance, its own address.
  const panel = await openSwitcher(page);
  await panel.getByRole("button", { name: "Create a new account" }).click();
  await createAccount(page, { opened: true });
  await expect(header(page)).toHaveText("Account 2");
  const empty = await mainAddress(page);
  expect(empty.address).not.toBe(funded.address);
  await expect(balance).toHaveText(/^\$0\.00/);
  await expect(page.getByTestId("asset-USDC")).toHaveCount(0);

  // Back, with no password: the funded account's balance and address, and nothing of the
  // empty one's.
  await switchTo(page, "Test account");
  await expect(balance).toHaveText(/^\$25\.00/);
  await expect(page.getByTestId("asset-USDC")).toContainText("$25.00");
  await expect(headerAddress(page)).toHaveAttribute("title", funded.address);
  expect((await mainAddress(page)).address).toBe(funded.address);
});

test("clearing account data leaves only this browser's settings", async ({
  page,
}) => {
  test.setTimeout(300_000);
  await page.route("https://**/*", (route) => route.abort());
  await installPool(page, mock);
  // Each page records, before the app runs, the SEAL keys it finds.
  await page.addInitScript(() => {
    const seal = (storage: Storage) =>
      Object.keys(storage).filter((key) => /^seal[:.-]/.test(key));
    Object.assign(window, {
      sealAtStart: { local: seal(localStorage), session: seal(sessionStorage) },
    });
  });
  await createAccount(page, { password: DEVICE });
  await expect(header(page)).toHaveText("Account 1");
  // A pending claim code, a theme chosen, and a database a later release might add.
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        sessionStorage.setItem("seal:claim-link", "secret-claim-code");
        localStorage.setItem("seal:appearance", "dark");
        const request = indexedDB.open("seal-later-release-v9", 1);
        request.onsuccess = () => resolve(request.result.close());
      }),
  );
  await go(page, "Settings");
  const section = page.locator(".clear-account");
  await section.getByRole("button", { name: "Clear account data" }).click();
  const confirm = section.getByRole("group", { name: "Confirm clearing" });
  await confirm
    .getByLabel(
      "I have the recovery words or recovery file of every account here.",
    )
    .check();
  const clear = confirm.getByRole("button", { name: "Clear account data" });
  await expect(clear).toBeDisabled();
  const password = confirm.getByLabel("Device password", { exact: true });
  await password.fill("not the device password");
  await clear.click();
  await expect(confirm.locator(".clear-account-error")).toContainText(
    "That password doesn’t open this account",
  );
  await expect(
    confirm.getByRole("button", { name: "Download account file first" }),
  ).toBeVisible();
  await expect(clear).toBeDisabled();
  await password.fill(DEVICE);
  const reloaded = page.waitForEvent("load");
  await clear.click();
  await reloaded;
  const left = await page.evaluate(async () => ({
    ...(
      window as unknown as {
        sealAtStart: { local: string[]; session: string[] };
      }
    ).sealAtStart,
    databases: (await indexedDB.databases()).map((db) => db.name),
  }));
  // Settings stay. The unlock clock writes the time of the click that cleared, on its way out of
  // the page, and the lock time stays so a frozen tab voids its unlock when it wakes
  // (KEPT_SIGNALS in account-clear.ts): times that name no account.
  const kept = [
    "seal:appearance",
    "seal:selected-deployment",
    "seal:last-activity:v1",
    "seal:locked-at:v1",
  ];
  expect(left.local.filter((key) => !kept.includes(key))).toEqual([]);
  expect(left.local).toContain("seal:appearance");
  expect(left.session).toEqual([]);
  expect(left.databases).not.toContain("seal-later-release-v9");
  await expect(header(page)).toHaveCount(0);
});
