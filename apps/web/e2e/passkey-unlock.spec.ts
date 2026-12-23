import { devices, expect, test, type Page } from "./fixtures/test";
import mock from "../test-support/fork-deployment.ts";
import { installPool } from "./fixtures/seal-pool";
import {
  accountDock,
  accountSignup,
  createAccount,
  DEVICE_PASSWORD,
  lockAccount,
  lockedAccount,
  openAccountDock,
  shot,
  unlockAccount,
} from "./fixtures/account-setup";
import { navigateMobile } from "./mobile-navigation";

/**
 * Passkey unlock with Chromium's virtual authenticator (CDP WebAuthn), which evaluates PRF
 * (hmac-secret) as a platform passkey does. A passkey needs a hostname for its RP ID, so these
 * tests open the configured dev server at localhost instead of 127.0.0.1.
 * WebKit has no virtual authenticator: the iPhone test runs Chromium with the iPhone's agent.
 */
test.use({
  baseURL: async ({ baseURL }, use) => {
    const base = new URL(baseURL!);
    base.hostname = "localhost";
    await use(base.origin);
  },
});

async function authenticator(page: Page, prf = true) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable", { enableUI: false });
  const { authenticatorId } = await cdp.send(
    "WebAuthn.addVirtualAuthenticator",
    {
      options: {
        protocol: "ctap2",
        ctap2Version: "ctap2_1",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
        hasPrf: prf,
      },
    },
  );
  return {
    /** The next prompts fail verification, as when the person closes Face ID. */
    refuse: (refused: boolean) =>
      cdp.send("WebAuthn.setUserVerified", {
        authenticatorId,
        isUserVerified: !refused,
      }),
    credentials: async () =>
      (await cdp.send("WebAuthn.getCredentials", { authenticatorId }))
        .credentials,
  };
}

async function settings(page: Page) {
  const button = page
    .getByRole("button", { name: "Settings", exact: true })
    .first();
  if (await button.isVisible()) await button.click();
  else await navigateMobile(page, "Settings");
  const section = page.getByRole("region", { name: "Account and backup" });
  await expect(section).toBeVisible();
  return section;
}

/** The stored access record's passkey part: only the wrap, the passkey's id and salt. */
async function savedPasskey(page: Page) {
  return page.evaluate(
    () =>
      new Promise<Record<string, unknown> | undefined>((resolve, reject) => {
        const open = indexedDB.open("seal-accounts");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const store = open.result
            .transaction("encrypted", "readonly")
            .objectStore("encrypted");
          const cursor = store.openCursor();
          cursor.onsuccess = () => {
            const at = cursor.result;
            if (!at) return resolve(undefined);
            if (String(at.key).startsWith("seal:account-access:"))
              return resolve(JSON.parse(at.value).passkey);
            at.continue();
          };
        };
      }),
  );
}

async function passwordUnlock(page: Page) {
  const dock = lockedAccount(page);
  await dock
    .getByLabel("Device password", { exact: true })
    .fill(DEVICE_PASSWORD);
  await dock.getByRole("button", { name: "Unlock", exact: true }).click();
  await expect(dock).toHaveCount(0, { timeout: 30_000 });
}

/** After choosing a password at setup, adding a passkey is an explicit Settings action. */
async function addPasskey(page: Page) {
  await createAccount(page);
  const section = await settings(page);
  const row = section.locator(".setting-row", {
    hasText: /(?:Face ID|Windows Hello|Passkey|Touch ID) unlock/,
  });
  await row.getByRole("button", { name: "Turn on", exact: true }).click();
  const setup = accountDock(page);
  await setup
    .getByLabel("Device password", { exact: true })
    .fill(DEVICE_PASSWORD);
  await setup.getByRole("button", { name: "Continue", exact: true }).click();
}

/** Desktop Chrome's user agent is Windows'; the Pixel's names no platform method. */
const labels = {
  desktop: {
    unlock: "Unlock with Windows Hello",
    turnOn: "Turn on Windows Hello",
    on: "Windows Hello unlock is on.",
    title: "Windows Hello unlock",
  },
  phone: {
    unlock: "Unlock with passkey",
    turnOn: "Turn on passkey unlock",
    on: "Passkey unlock is on.",
    title: "Passkey unlock",
  },
};

for (const shape of ["desktop", "phone"] as const)
  test(`${shape}: turn on passkey unlock, lock, unlock with it, fall back to the password, turn it off`, async ({
    browser,
  }) => {
    test.setTimeout(240_000);
    const label = labels[shape];
    const { defaultBrowserType: _, ...phone } = devices["Pixel 7"];
    const context = await browser.newContext(
      shape === "phone"
        ? phone
        : {
            ...devices["Desktop Chrome"],
            viewport: { width: 1440, height: 1050 },
          },
    );
    const page = await context.newPage();
    try {
      const passkeys = await authenticator(page);
      await installPool(page, mock);
      await addPasskey(page);
      const offer = accountDock(page);
      await expect(offer.getByText(/real backup/)).toBeVisible();
      await expect(
        offer.getByLabel("Device password", { exact: true }),
      ).toHaveCount(0);
      await offer
        .getByRole("button", { name: label.turnOn, exact: true })
        .click();
      await expect(offer.getByText(label.on)).toBeVisible();
      expect(await passkeys.credentials()).toHaveLength(1);
      expect(Object.keys((await savedPasskey(page))!).sort()).toEqual([
        "credentialId",
        "salt",
        "version",
        "wrappedKey",
      ]);
      await offer.getByRole("button", { name: "Done", exact: true }).click();
      await expect(accountDock(page)).toHaveCount(0);

      // Settings shows it on.
      let section = await settings(page);
      await expect(
        section.getByText(label.title, { exact: true }),
      ).toBeVisible();
      await expect(section.getByText(/On in this browser/)).toBeVisible();

      // Lock, then unlock with the passkey: no password typed.
      await lockAccount(page);
      let dock = await openAccountDock(page);
      await dock
        .getByRole("button", { name: label.unlock, exact: true })
        .click();
      await expect(lockedAccount(page)).toHaveCount(0, { timeout: 30_000 });

      // Set up again from Settings: the device password is asked, and checked.
      section = await settings(page);
      await section
        .getByRole("button", { name: "Set up again", exact: true })
        .click();
      const setup = accountDock(page);
      await setup
        .getByLabel("Device password", { exact: true })
        .fill("not the device password");
      const next = setup.getByRole("button", { name: "Continue", exact: true });
      await next.click();
      await expect(setup.getByRole("alert")).toContainText("password");
      await expect(
        setup.getByRole("button", { name: label.turnOn, exact: true }),
      ).toHaveCount(0);
      await setup
        .getByLabel("Device password", { exact: true })
        .fill(DEVICE_PASSWORD);
      await next.click();
      // Then a tap of its own makes the passkey (Safari prompts only straight after a tap).
      await setup
        .getByRole("button", { name: label.turnOn, exact: true })
        .click();
      await expect(setup.getByText(label.on)).toBeVisible();
      await setup.getByRole("button", { name: "Done", exact: true }).click();

      // A refused prompt falls back to the password, with a plain message.
      await lockAccount(page);
      dock = await openAccountDock(page);
      await passkeys.refuse(true);
      await dock
        .getByRole("button", { name: label.unlock, exact: true })
        .click();
      await expect(dock.getByRole("alert")).toContainText(
        "Enter your device password instead",
      );
      await expect(
        dock.getByLabel("Device password", { exact: true }),
      ).toBeFocused();
      await passwordUnlock(page);
      await passkeys.refuse(false);

      // Turn off: the wrap goes, and the unlock screen asks for the password only.
      section = await settings(page);
      const row = section.locator(".setting-row", { hasText: label.title });
      await row.getByRole("button", { name: "Turn off", exact: true }).click();
      await expect(
        row.getByRole("button", { name: "Turn on", exact: true }),
      ).toBeVisible();
      expect(await savedPasskey(page)).toBeUndefined();
      await lockAccount(page);
      dock = await openAccountDock(page);
      await expect(
        dock.getByLabel("Device password", { exact: true }),
      ).toBeVisible();
      await expect(
        dock.getByRole("button", { name: label.unlock }),
      ).toHaveCount(0);
      await passwordUnlock(page);
    } finally {
      await context.close();
    }
  });

test("a passkey without PRF: nothing is turned on, and the password still unlocks", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await authenticator(page, false);
  await installPool(page, mock);
  await addPasskey(page);
  const offer = accountDock(page);
  await offer.getByRole("button", { name: /^Turn on / }).click();
  await expect(offer.getByRole("alert")).toContainText(
    "can’t protect an encryption key",
  );
  expect(await savedPasskey(page)).toBeUndefined();
  await offer.getByRole("button", { name: "Cancel", exact: true }).click();
  await lockAccount(page);
  const dock = await openAccountDock(page);
  await expect(dock.getByRole("button", { name: /^Unlock with / })).toHaveCount(
    0,
  );
  await passwordUnlock(page);
});

for (const refuse of [false, true]) {
  test(`an iPhone offers Face ID first and checks ${refuse ? "the password after a cancelled prompt" : "Face ID again"} to clear account data`, async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const { defaultBrowserType: _, ...iPhone } = devices["iPhone 15"];
    const context = await browser.newContext({
      ...iPhone,
      deviceScaleFactor: 1,
      colorScheme: refuse ? "light" : "dark",
    });
    const page = await context.newPage();
    try {
      const passkeys = await authenticator(page);
      await installPool(page, mock);
      await addPasskey(page);
      const offer = accountDock(page);
      await offer
        .getByRole("button", { name: "Turn on Face ID", exact: true })
        .click();
      await expect(offer.getByText("Face ID unlock is on.")).toBeVisible();
      await offer.getByRole("button", { name: "Done", exact: true }).click();
      await lockAccount(page);
      const dock = await openAccountDock(page);
      const faceId = dock.getByRole("button", {
        name: "Unlock with Face ID",
        exact: true,
      });
      const password = dock.getByLabel("Device password", { exact: true });
      await expect(faceId).toBeVisible();
      await expect(password).toHaveCount(0);
      await expect(
        dock.getByRole("button", { name: "Use recovery words" }),
      ).toBeVisible();
      const create = dock.getByRole("button", { name: "Create a new account" });
      const nav = page.getByRole("navigation", { name: "Mobile navigation" });
      await page.evaluate(() => document.fonts.ready);
      const expectOptionsInReach = async () => {
        const last = (await create.boundingBox())!;
        expect(last.height).toBeGreaterThanOrEqual(44);
        expect(last.y + last.height).toBeLessThan((await nav.boundingBox())!.y);
        await expect(create).toBeInViewport({ ratio: 1 });
      };
      await expectOptionsInReach();
      await shot(page, "phone-face-id");
      await dock.getByRole("button", { name: "Use device password" }).tap();
      await expect(password).toBeFocused();
      await expect(password).toHaveCSS("font-size", "16px");
      await expectOptionsInReach();
      await shot(page, "phone-password");
      await faceId.tap();
      await expect(lockedAccount(page)).toHaveCount(0, { timeout: 30_000 });

      // Even an account just opened with Face ID requires a new, successful prompt.
      await settings(page);
      const section = page.locator(".clear-account");
      await section.getByRole("button", { name: "Clear account data" }).tap();
      const confirm = section.getByRole("group", { name: "Confirm clearing" });
      const method = confirm.getByRole("button", {
        name: "Face ID",
        exact: true,
      });
      const clear = confirm.getByRole("button", { name: "Clear account data" });
      await expect(method).toHaveAttribute("aria-pressed", "true");
      await expect(clear).toBeDisabled();
      await confirm.getByRole("checkbox").check();
      const button = (await clear.boundingBox())!;
      expect(button.y + button.height).toBeLessThan(
        (await nav.boundingBox())!.y,
      );
      await shot(page, "phone-remove");
      if (refuse) {
        await passkeys.refuse(true);
        await clear.tap();
        await expect(confirm.locator(".clear-account-error")).toContainText(
          "Nothing was changed",
        );
        await expect(
          confirm.getByLabel("Device password", { exact: true }),
        ).toBeVisible();
        await expect(clear).toBeDisabled();
        expect(await savedPasskey(page)).toBeDefined();
        await confirm
          .getByLabel("Device password", { exact: true })
          .fill(DEVICE_PASSWORD);
      }
      const reloaded = page.waitForEvent("load");
      await clear.tap();
      await reloaded;
      await expect(accountSignup(page)).toBeVisible();
      await expect(nav).toHaveCount(0);
      expect(await savedPasskey(page)).toBeUndefined();
      // A fresh device has no tabs on the welcome screen.
      await page.goto("/?page=settings");
      await expect(page.locator(".clear-account-start")).toBeDisabled();
    } finally {
      await context.close();
    }
  });
}
test("a locked account survives a cancelled removal and can be removed on a fresh passkey prompt", async ({
  page,
}) => {
  await authenticator(page);
  await installPool(page, mock);
  await addPasskey(page);
  const offer = accountDock(page);
  await offer.getByRole("button", { name: /^Turn on / }).click();
  await offer.getByRole("button", { name: "Done", exact: true }).click();
  await lockAccount(page);
  await page.locator(".locked-account .account-switcher-trigger").click();
  const accounts = page.getByRole("dialog", {
    name: "Accounts on this device",
  });
  await accounts.getByRole("button", { name: "Options for Account 1" }).click();
  await accounts
    .getByRole("button", { name: "Remove from this device" })
    .click();
  const confirm = accounts.getByRole("group", {
    name: "Remove Account 1 from this device",
  });
  await confirm.getByRole("checkbox").check();
  const remove = confirm.getByRole("button", { name: "Remove", exact: true });
  const passkey = confirm.locator(".removal-method button").first();
  await expect(passkey).toHaveAttribute("aria-pressed", "true");
  // Cancel just this request. The next tap uses the original virtual authenticator.
  await page.evaluate(() => {
    const credentials = navigator.credentials;
    const get = credentials.get.bind(credentials);
    credentials.get = (options) => {
      Reflect.deleteProperty(credentials, "get");
      return get({ ...options, signal: AbortSignal.abort() });
    };
  });
  await remove.click();
  await expect(confirm.locator(".clear-account-error")).toContainText(
    "Nothing was changed",
  );
  await expect(remove).toBeDisabled();
  expect(await savedPasskey(page)).toBeDefined();
  await passkey.click();
  await remove.click();
  await expect(page.locator(".account-switcher-trigger")).toHaveCount(0);
  expect(await savedPasskey(page)).toBeUndefined();
});

test("choosing a password finishes signup without a second unlock prompt", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await authenticator(page);
  await installPool(page, mock);
  await createAccount(page);
  await lockAccount(page);
  await unlockAccount(page);
  const section = await settings(page);
  await expect(
    section.getByRole("button", { name: "Turn on", exact: true }),
  ).toBeVisible();
});

test("an account unlocked with a passkey moves to another tab without the password", async ({
  page,
  context,
}) => {
  test.setTimeout(180_000);
  await authenticator(page);
  await installPool(page, mock);
  await addPasskey(page);
  await accountDock(page)
    .getByRole("button", { name: /^Turn on / })
    .click();
  await accountDock(page)
    .getByRole("button", { name: "Done", exact: true })
    .click();
  await lockAccount(page);
  await (await openAccountDock(page))
    .getByRole("button", { name: /^Unlock with / })
    .click();
  await expect(lockedAccount(page)).toHaveCount(0, { timeout: 30_000 });
  const otherTab = (tab: Page) =>
    lockedAccount(tab).filter({
      has: tab.getByRole("button", { name: "Open in this tab" }),
    });
  const next = await context.newPage();
  await installPool(next, mock);
  await otherTab(next)
    .getByRole("button", { name: "Open in this tab" })
    .click();
  await expect(otherTab(next)).toHaveCount(0);
  await expect(accountDock(next)).toHaveCount(0);
  await expect(otherTab(page)).toBeVisible();
  await otherTab(page)
    .getByRole("button", { name: "Open in this tab" })
    .click();
  await expect(otherTab(page)).toHaveCount(0);
  await expect(otherTab(next)).toBeVisible();
});

for (const mobile of [true, false])
  test(`the first visit offers signup on ${mobile ? "iPhone" : "desktop"}`, async ({
    browser,
  }) => {
    const { defaultBrowserType: _, ...phone } = devices["iPhone 15"];
    const context = await browser.newContext(
      mobile
        ? { ...phone, deviceScaleFactor: 1, colorScheme: "dark" }
        : { viewport: { width: 1440, height: 980 } },
    );
    try {
      const page = await context.newPage();
      const platform = await authenticator(page);
      await installPool(page, mock);
      const card = page.locator(".account-signup");
      const start = card.getByRole("button", {
        name: "Create account",
        exact: true,
      });
      const restore = card.getByRole("button", {
        name: "Restore account",
        exact: true,
      });
      await expect(start).toBeVisible();
      await expect(restore).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      const a = (await start.boundingBox())!;
      const b = (await restore.boundingBox())!;
      expect(Math.min(a.height, b.height)).toBeGreaterThanOrEqual(44);
      expect(b.y).toBeGreaterThan(a.y + a.height);
      expect(b.width).toBe(a.width);
      await shot(page, "welcome");
      if (mobile) {
        await page.setViewportSize({ width: 320, height: 680 });
        await expect(start).toBeInViewport({ ratio: 1 });
        await page.setViewportSize({ width: 393, height: 820 });
      }
      await start.click();
      const dock = accountDock(page);
      await expect(
        dock.getByRole("heading", { name: "Create your account" }),
      ).toBeVisible();
      const password = dock.getByLabel("Device password", { exact: true });
      const faceID = dock.getByRole("button", {
        name: /^Continue with /,
      });
      await expect(
        dock.getByRole("button", { name: "Use a password instead" }),
      ).toBeVisible();
      await expect(faceID).toBeVisible();
      await expect(password).toHaveCount(0);
      await shot(page, "face-id-signup");
      await faceID.click();
      await expect(
        dock.getByRole("heading", { name: "Your account is ready" }),
      ).toBeVisible({ timeout: 30000 });
      expect((await platform.credentials()).length).toBe(1);
      expect(await savedPasskey(page)).toBeDefined();
      await dock.getByRole("button", { name: "Do this later" }).click();
      if (!mobile) {
        await expect(dock).toHaveCount(0);
        await lockAccount(page);
        const locked = await openAccountDock(page);
        await expect(
          locked.getByLabel("Device password", { exact: true }),
        ).toHaveCount(0);
        await locked.getByRole("button", { name: /^Unlock with / }).click();
        await expect(locked).toHaveCount(0, { timeout: 30_000 });
        return;
      }
      await expect(dock).toHaveCount(0);
      await expect(start).toHaveCount(0);
      const section = await settings(page);
      await expect(
        section.getByText("Face ID unlock", { exact: true }),
      ).toBeVisible();
      await expect(
        section.getByRole("button", { name: "Change device password" }),
      ).toHaveCount(0);
      await expect(
        section
          .locator(".setting-row")
          .filter({ hasText: "Face ID unlock" })
          .getByRole("button"),
      ).toHaveCount(0);
      await lockAccount(page);
      await page.reload();
      await expect(lockedAccount(page)).toBeVisible();
      await expect(start).toHaveCount(0);
      const locked = await openAccountDock(page);
      const unlock = locked.getByRole("button", {
        name: "Unlock with Face ID",
      });
      await expect(unlock).toBeVisible();
      await expect(
        locked.getByRole("button", { name: "Use device password" }),
      ).toHaveCount(0);
      await dismissNextAssertion(page);
      await unlock.tap();
      await expect(locked.getByRole("alert")).toContainText(
        "Try your passkey again",
      );
      await expect(locked.getByLabel("Device password")).toHaveCount(0);
      await expect(
        locked.getByRole("button", { name: "Use recovery words" }),
      ).toBeVisible();
      expect((await platform.credentials()).length).toBe(1);
      await unlock.tap();
      await expect(locked).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "Refresh balances", exact: true }),
      ).toBeVisible({ timeout: 30000 });
    } finally {
      await context.close();
    }
  });

/** Dismiss one sign-in prompt. The next call goes back to the virtual authenticator. */
async function dismissNextAssertion(page: Page) {
  await page.evaluate(() => {
    const credentials = navigator.credentials;
    const get = credentials.get;
    credentials.get = async () => {
      credentials.get = get;
      throw new DOMException("Cancelled", "NotAllowedError");
    };
  });
}

test("an iPhone can retry confirmation without registering a second passkey", async ({
  browser,
}) => {
  const { defaultBrowserType: _, ...phone } = devices["iPhone 15"];
  const context = await browser.newContext(phone);
  try {
    const page = await context.newPage();
    const platform = await authenticator(page);
    await installPool(page, mock);
    await page
      .locator(".account-signup")
      .getByRole("button", { name: "Create account", exact: true })
      .tap();
    const dock = accountDock(page);
    await page.setViewportSize({ width: 852, height: 393 });
    await dismissNextAssertion(page);
    await dock.getByRole("button", { name: "Continue with Face ID" }).tap();
    const confirm = dock.getByRole("button", { name: "Confirm", exact: true });
    await expect(confirm).toBeVisible();
    expect(await savedPasskey(page)).toBeUndefined();
    await confirm.tap();
    await expect(
      dock.getByRole("heading", { name: "Your account is ready" }),
    ).toBeVisible();
    expect((await platform.credentials()).length).toBe(1);
    expect(await savedPasskey(page)).toBeDefined();
  } finally {
    await context.close();
  }
});

test("mobile signup can fall back to a password after passkey cancellation", async ({
  browser,
}) => {
  const { defaultBrowserType: _, ...phone } = devices["iPhone 15"];
  const context = await browser.newContext(phone);
  try {
    const page = await context.newPage();
    const platform = await authenticator(page);
    await installPool(page, mock);
    await page
      .locator(".account-signup")
      .getByRole("button", { name: "Create account", exact: true })
      .tap();
    const dock = accountDock(page);
    await platform.refuse(true);
    await dock.getByRole("button", { name: "Continue with Face ID" }).tap();
    await expect(dock.getByRole("alert")).toBeVisible();
    expect(await savedPasskey(page)).toBeUndefined();
    await dock.getByRole("button", { name: "Use a password instead" }).tap();
    await dock
      .getByLabel("Device password", { exact: true })
      .fill(DEVICE_PASSWORD);
    await dock
      .getByLabel("Confirm device password", { exact: true })
      .fill(DEVICE_PASSWORD);
    await dock
      .getByRole("button", { name: "Create account", exact: true })
      .tap();
    await expect(
      dock.getByRole("heading", { name: "Your account is ready" }),
    ).toBeVisible();
    expect(await savedPasskey(page)).toBeUndefined();
  } finally {
    await context.close();
  }
});

test("a phone without passkey encryption can still create an account with a password", async ({
  browser,
}) => {
  const { defaultBrowserType: _, ...phone } = devices["Pixel 7"];
  const context = await browser.newContext(phone);
  try {
    const page = await context.newPage();
    await authenticator(page, false);
    await installPool(page, mock);
    const card = page.locator(".account-signup");
    await card
      .getByRole("button", { name: "Create account", exact: true })
      .tap();
    const dock = accountDock(page);
    await dock.getByRole("button", { name: "Continue with a passkey" }).tap();
    await expect(dock.getByRole("alert")).toContainText(
      "Use a device password instead",
    );
    expect(await savedPasskey(page)).toBeUndefined();
    await dock.getByRole("button", { name: "Use a password instead" }).tap();
    await expect(
      dock.getByLabel("Device password", { exact: true }),
    ).toBeVisible();
    await dock.getByRole("button", { name: "Back", exact: true }).tap();
    await card
      .getByRole("button", { name: "Restore account", exact: true })
      .tap();
    await expect(
      dock.getByRole("heading", { name: "Restore your account" }),
    ).toBeVisible();
  } finally {
    await context.close();
  }
});

test("a slow passkey check leaves signup usable and keeps a password already in progress", async ({
  page,
}) => {
  await authenticator(page);
  await page.addInitScript(() => {
    const ready = new Promise((resolve) => {
      window.addEventListener(
        "finish-capability-check",
        () =>
          resolve({
            "extension:prf": true,
            userVerifyingPlatformAuthenticator: true,
          }),
        { once: true },
      );
    });
    Object.defineProperty(PublicKeyCredential, "getClientCapabilities", {
      value: () => ready,
    });
  });
  await installPool(page, mock);
  await accountSignup(page).click();
  const dock = accountDock(page);
  const passkey = dock.getByRole("button", { name: /^Continue with / });
  await expect(passkey).toBeDisabled();
  await dock.getByRole("button", { name: "Use a password instead" }).click();
  const field = dock.getByLabel("Device password", { exact: true });
  await field.fill(DEVICE_PASSWORD);
  await page.evaluate(() =>
    window.dispatchEvent(new Event("finish-capability-check")),
  );
  await expect(
    dock.getByRole("button", { name: "Change unlock method" }),
  ).toBeVisible();
  await expect(field).toBeFocused();
  await expect(field).toHaveValue(DEVICE_PASSWORD);
});
