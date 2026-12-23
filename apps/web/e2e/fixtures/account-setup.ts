import { readRecoverySheet } from "@seal-pool/sdk";
import { expect, type Locator, type Page } from "@playwright/test";
import { mkdir, readFile } from "node:fs/promises";
import { navigateMobile } from "../mobile-navigation";
import type { Config } from "../../src/types";

/** Save a locked account so the next visit opens the wallet without starting a sync. */
export async function saveLockedAccount(page: Page, config: Config) {
  await page.goto("/sandbox");
  await expect(page.locator(".app-shell")).toBeVisible();
  await page.evaluate(async (deployment) => {
    const path = "/e2e/fixtures/account-access.ts";
    const { accountAccessFixture } = await import(/* @vite-ignore */ path);
    const account = await accountAccessFixture(deployment);
    await account.enroll();
    account.close();
  }, config);
}

/** Writes step screenshots when SEAL_ACCOUNT_SHOTS names a directory. */
export async function shot(page: Page, name: string) {
  const dir = process.env.SEAL_ACCOUNT_SHOTS;
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  // Docked panels fade in; capture them settled.
  await page.waitForTimeout(500);
  const size = page.viewportSize();
  const theme = await page.evaluate(
    () => document.documentElement.dataset.theme || "light",
  );
  await page.screenshot({
    path: `${dir}/${name}-${size?.width}-${theme === "blue" ? "dark" : "light"}.png`,
  });
}

export const accountSignup = (page: Page) =>
  page
    .locator(".account-signup, .balance-card")
    .getByRole("button", { name: /^(Create account|Get started)$/ });

export const accountRestore = (page: Page) =>
  page
    .locator(".account-signup, .balance-card")
    .getByRole("button", { name: "Restore account", exact: true });

export const accountDock = (page: Page) => page.locator(".account-dock");

/** Where a locked account opens: the Overview's card, or the iPhone app's lock screen. */
export const lockedAccount = (page: Page) =>
  page.locator(".locked-account-card, .account-lock");

/** Opens an account from the Overview. First visits go straight to the requested flow. */
export const accountOpener = (page: Page, firstVisit = accountSignup(page)) =>
  page
    .getByRole("button", {
      name: /^(Unlock account|Already have an account\? Open or restore it|Open account)$/,
    })
    .or(firstVisit)
    .first();

/**
 * Where an account opens: the locked Overview's card when it has the form, else the account dock
 * from the Overview's opener or from `opener`.
 */
export async function openAccountDock(page: Page, opener?: Locator) {
  if (!opener) {
    const locked = lockedAccount(page);
    await expect(locked.or(accountOpener(page)).first()).toBeVisible();
    if (await locked.isVisible()) return locked;
  }
  await (opener ?? accountOpener(page)).click();
  await expect(accountDock(page)).toBeVisible();
  return accountDock(page);
}

/** The device password every test account uses. */
export const DEVICE_PASSWORD = "harbor velvet quantum meadow";

/** Read just the code printed on the sheet. Never put the sheet in assertion output. */
export async function setupCode(file: string) {
  const pdf = (await readFile(file)).toString("latin1");
  const code = /\(Setup code\) Tj ET\s+BT [^\n]*?\((\d{6})\) Tj/.exec(pdf)?.[1];
  if (!code) throw new Error("Missing PDF setup code");
  return code;
}

/** Read the same recovery sheet as the wallet. */
export async function recoveryWords(file: string) {
  return readRecoverySheet(await readFile(file));
}

/**
 * The password step: a new device password for a device's first account, the device password
 * while every account is locked, nothing while one is unlocked (they share it).
 */
async function fillDevicePassword(scope: Locator, password: string) {
  const field = scope.getByLabel("Device password", { exact: true });
  const confirm = scope.getByLabel("Confirm device password", { exact: true });
  if (await confirm.isVisible()) {
    await field.fill(password);
    await confirm.fill(password);
  } else if (await field.isVisible()) await field.fill(password);
}

type CreateOptions = {
  opener?: Locator;
  shots?: boolean;
  opened?: boolean;
  password?: string;
  /** Leave before checking the recovery file (deposits then wait for it). */
  skipCheck?: boolean;
};

/** Stop at the choice of backup method, before any words are displayed or downloaded. */
export async function startAccount(page: Page, options: CreateOptions = {}) {
  const password = options.password ?? DEVICE_PASSWORD;
  const dock = options.opened
    ? accountDock(page)
    : await openAccountDock(page, options.opener);
  const start = dock.getByRole("button", { name: /Create a new account/ });
  if (await start.isVisible()) await start.click();
  const create = accountDock(page);
  await expect(
    create.getByRole("heading", { name: "Create your account" }),
  ).toBeVisible();
  const usePassword = create.getByRole("button", {
    name: "Use a password instead",
    exact: true,
  });
  await expect(
    usePassword.or(
      create.getByRole("button", { name: "Create account", exact: true }),
    ),
  ).toBeVisible();
  if (await usePassword.isVisible()) await usePassword.click();
  await fillDevicePassword(create, password);
  if (options.shots) await shot(page, "1-create-password");
  await create
    .getByRole("button", { name: "Create account", exact: true })
    .click();
  await expect(
    create.getByRole("heading", { name: "Back up your recovery words" }),
  ).toBeVisible({ timeout: 30_000 });
  await expect(
    create.getByRole("button", { name: "Do this later", exact: true }),
  ).toBeVisible();
  if (options.shots) await shot(page, "2-create-recovery-file");
  return { create, password };
}

export async function checkPaperBackup(dock: Locator) {
  const words = dock.locator(".recovery-word");
  await expect(words).toHaveCount(24);
  // Keep the test account's words inside this tab and out of logs and traces.
  const copy = await dock
    .page()
    .evaluateHandle(() =>
      Array.from(
        document.querySelectorAll(".recovery-word"),
        (item) => item.textContent!,
      ),
    );
  await dock.getByRole("button", { name: "I’ve written them down" }).click();
  await expect(words).toHaveCount(0);
  const fields = dock.locator('.recovery-paper-check input[type="password"]');
  await expect(fields).toHaveCount(3);
  const submit = dock.getByRole("button", { name: "Check words" });
  await expect(submit).toBeDisabled();
  for (const field of await fields.all()) await field.fill("incorrect-word");
  await submit.click();
  await expect(dock.getByRole("alert")).toContainText(
    "Those words don’t match",
  );
  await fields.evaluateAll((inputs, copy) => {
    const set = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!;
    for (const input of inputs) {
      const number = Number(
        input.closest("label")!.textContent!.match(/\d+/)![0],
      );
      set.call(input, copy[number - 1]);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }, copy);
  await copy.dispose();
  await submit.click();
  await expect(dock.getByRole("status")).toContainText(
    "Recovery words checked",
  );
  await dock.getByRole("button", { name: "Done", exact: true }).click();
  await expect(dock).toHaveCount(0);
}

/** Create an account and confirm its printed code, unless the caller wants to skip the check. */
export async function createAccount(page: Page, options: CreateOptions = {}) {
  const { create, password } = await startAccount(page, options);
  const downloaded = page.waitForEvent("download");
  await create
    .getByRole("button", { name: "Save recovery file (PDF)" })
    .click();
  const download = await downloaded;
  expect(download.suggestedFilename()).toMatch(
    /^seal-account-.+-[A-Z][a-z]{2}-\d{1,2}-\d{4}\.pdf$/,
  );
  const file = (await download.path())!;
  if (options.skipCheck) {
    await create
      .getByRole("button", { name: /Do this later/ })
      .first()
      .click();
    await expect(accountDock(page)).toHaveCount(0, { timeout: 30_000 });
    return { password, file };
  }
  await expect(
    create.getByRole("heading", { name: "Check your recovery file" }),
  ).toBeVisible();
  await create
    .getByLabel("Setup code", { exact: true })
    .fill(await setupCode(file));
  if (options.shots) await shot(page, "3-create-check");
  await create
    .getByRole("button", { name: "Check recovery file", exact: true })
    .click();
  // After the check: print it, then delete the download.
  await expect(
    create.getByRole("heading", { name: "Keep an offline copy" }),
  ).toBeVisible({ timeout: 30_000 });
  await create.getByRole("button", { name: "Done", exact: true }).click();
  await expect(accountDock(page)).toHaveCount(0, { timeout: 30_000 });
  return { password, file };
}

/** Restore from the start screen, the unlock screen or Settings: the recovery file, a device password. */
export async function restoreAccount(
  page: Page,
  file: string,
  password = DEVICE_PASSWORD,
  options: {
    opener?: Locator;
    shots?: boolean;
    opened?: boolean;
    /** An account file to merge in, as from Settings → Download. */
    accountFile?: string;
  } = {},
) {
  const dock = options.opened
    ? accountDock(page)
    : await openAccountDock(
        page,
        options.opener ??
          ((await lockedAccount(page).isVisible())
            ? undefined
            : accountOpener(page, accountRestore(page))),
      );
  const restore = dock.getByRole("button", {
    name: /Restore with recovery words|Use (your )?recovery words/,
  });
  if (await restore.first().isVisible()) await restore.first().click();
  const panel = accountDock(page);
  await expect(
    panel.getByRole("heading", { name: "Restore your account" }),
  ).toBeVisible();
  await panel
    .getByLabel("Your recovery file", { exact: true })
    .setInputFiles(file);
  if (options.shots) await shot(page, "5-restore-file");
  await panel.getByRole("button", { name: "Continue", exact: true }).click();
  // The words found their account (and any backups): the password step is up.
  await expect(
    panel.getByRole("button", { name: "Restore account", exact: true }),
  ).toBeVisible({ timeout: 60_000 });
  await fillDevicePassword(panel, password);
  if (options.accountFile) {
    await panel.getByText("Add an account file too").click();
    await panel
      .getByLabel("Account file (optional)", { exact: true })
      .setInputFiles(options.accountFile);
  }
  if (options.shots) await shot(page, "6-restore-password");
  await panel
    .getByRole("button", { name: "Restore account", exact: true })
    .click();
  await expect(
    panel.getByText(/Account restored|Restored and merged/),
  ).toBeVisible({
    timeout: 30_000,
  });
  if (options.shots) await shot(page, "7-restore-done");
  await panel.getByRole("button", { name: "Done", exact: true }).click();
  await expect(accountDock(page)).toHaveCount(0, { timeout: 30_000 });
}

/** A page of the app, from the desktop bar or the phone's navigation. */
export async function openPage(page: Page, name: string) {
  const bar = page.getByRole("navigation", { name: "Main navigation" });
  const phone = page.getByRole("navigation", { name: "Mobile navigation" });
  await expect(bar.or(phone).first()).toBeVisible();
  if (await bar.isVisible())
    await bar.getByRole("button", { name, exact: true }).click();
  else await navigateMobile(page, name);
}

/** Opens the detailed deposit panel from an activity shortcut or asset row. */
export async function openOverviewDeposit(page: Page) {
  await openPage(page, "Overview");
  await page
    .getByRole("main")
    .getByRole("button", { name: /^Shield (an asset|[A-Z][A-Z0-9]*)$/ })
    .first()
    .click();
  const panel = page.getByRole("dialog", { name: "Shield", exact: true });
  await expect(panel).toBeVisible();
  return panel;
}

/**
 * Use a position's inline actions or open its detail panel on a phone.
 * An asset without separate yield positions opens Withdraw directly.
 */
export async function openAssetAction(
  page: Page,
  symbol: string,
  action: "Shield" | "Unshield" | "Send",
) {
  const detail = page.locator(".asset-page");
  if (await detail.isVisible()) {
    if (
      (await detail.locator(".asset-page-identity").innerText()).includes(
        symbol,
      )
    )
      return detail.getByRole("button", { name: action, exact: true }).click();
    await page.getByRole("button", { name: "Back", exact: true }).click();
  }
  const row = page.getByTestId(`asset-${symbol}`).first();
  await expect(row).toBeVisible();
  const own = row.getByRole("button", {
    name: `${action} ${symbol}`,
    exact: true,
  });
  if (await own.isVisible()) return own.click();
  await row.getByRole("button", { name: new RegExp(`^${symbol}`) }).click();
  const panel = page
    .getByRole("dialog", { name: symbol, exact: true })
    .or(detail);
  const opened = page.getByRole("dialog", { name: action, exact: true });
  await expect(panel.or(opened).first()).toBeVisible();
  if (await panel.isVisible())
    await panel.getByRole("button", { name: action, exact: true }).click();
}

/** Opens the sandbox's detailed deposit panel from its USDC position. */
export async function openSandboxDeposit(page: Page) {
  await openPage(page, "Overview");
  await openAssetAction(page, "USDC", "Shield");
  const panel = page.getByRole("dialog", { name: "Shield", exact: true });
  await expect(panel).toBeVisible();
  return panel;
}

/**
 * Settings → Lock, then back to the Overview. A reload alone keeps the account open (until the
 * auto-lock delay passes with no activity), so a test that wants it locked locks it.
 */
export async function lockAccount(page: Page) {
  const settings = page
    .getByRole("button", { name: "Settings", exact: true })
    .first();
  if (await settings.isVisible()) await settings.click();
  else await navigateMobile(page, "Settings");
  const section = page.getByRole("region", { name: "Account and backup" });
  const lock = section.getByRole("button", { name: "Lock", exact: true });
  const locked = section.getByText("Account locked", { exact: true });
  // Already locked: nothing to do.
  await expect(lock.or(locked).first()).toBeVisible();
  if (await lock.isVisible()) await lock.click();
  await expect(locked).toBeVisible();
  await openPage(page, "Overview");
}

export async function unlockAccount(
  page: Page,
  password = DEVICE_PASSWORD,
  opener?: Locator,
) {
  const dock = await openAccountDock(page, opener);
  await dock.getByLabel("Device password", { exact: true }).fill(password);
  await dock.getByRole("button", { name: "Unlock", exact: true }).click();
  await expect(dock).toHaveCount(0, { timeout: 30_000 });
  await expect(accountDock(page)).toHaveCount(0);
}

/** Transfers → My private address: the account's public identity. */
export async function privateAddress(page: Page) {
  // The overview offers a refresh only once the account has synced.
  await expect(
    page.getByRole("button", { name: "Refresh balances", exact: true }),
  ).toBeVisible({ timeout: 60_000 });
  await page
    // "Shielded transfers" in the desktop bar, "Transfers" on a phone.
    .getByRole("button", { name: /^(Shielded transfers|Transfers)$/ })
    .first()
    .click();
  return readPrivateAddress(page);
}
export async function readPrivateAddress(page: Page) {
  await page.getByRole("tab", { name: "Receive", exact: true }).click();
  await page
    .getByRole("button", { name: "My private address", exact: true })
    .click();
  const address = await page
    .getByRole("textbox", { name: "Your private address", exact: true })
    .inputValue();
  await page
    .getByRole("dialog", { name: "Your private address" })
    .getByRole("button", { name: /^(Back|Close dialog)$/ })
    .click();
  expect(address).toMatch(/^SEAL_[A-Za-z]{1753}$/);
  return address;
}

/** Everything the browser keeps for this origin, as "Clear site data" does. */
export async function clearSiteData(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Storage.clearDataForOrigin", {
    origin: new URL(page.url()).origin,
    storageTypes: "all",
  });
  await page.evaluate(() => sessionStorage.clear());
  await cdp.detach();
}
