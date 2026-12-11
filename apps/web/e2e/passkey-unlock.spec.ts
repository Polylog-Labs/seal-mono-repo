import { devices, expect, test, type Page } from "./fixtures/test";
import mock from "../test-support/fork-deployment.ts";
import { installPool } from "./fixtures/seal-pool";
import {
  accountDock,
  createAccount,
  DEVICE_PASSWORD,
  lockAccount,
  openAccountDock,
  unlockAccount,
} from "./fixtures/account-setup";
import { navigateMobile } from "./mobile-navigation";

/**
 * Passkey unlock with Chromium's virtual authenticator (CDP WebAuthn), which evaluates PRF
 * (hmac-secret) as a platform passkey does. A passkey needs a hostname for its RP ID, so these
 * tests open the dev server at localhost instead of 127.0.0.1. Run with SEAL_TEST_URL.
 * WebKit has no virtual authenticator: the iPhone test runs Chromium with the iPhone's agent.
 */
const base = new URL(process.env.SEAL_TEST_URL || "http://127.0.0.1:5173");
base.hostname = "localhost";
test.use({ baseURL: base.origin });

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
  const dock = accountDock(page);
  await dock
    .getByLabel("Device password", { exact: true })
    .fill(DEVICE_PASSWORD);
  await dock.getByRole("button", { name: "Unlock", exact: true }).click();
  await expect(accountDock(page)).toHaveCount(0, { timeout: 30_000 });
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
      // Offered once, right after creating the account: the password just typed sets it up.
      await createAccount(page, { passkeyOffer: "keep" });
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
      await expect(accountDock(page)).toHaveCount(0, { timeout: 30_000 });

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
  await createAccount(page, { passkeyOffer: "keep" });
  const offer = accountDock(page);
  await offer.getByRole("button", { name: /^Turn on / }).click();
  await expect(offer.getByRole("alert")).toContainText(
    "can’t protect an encryption key",
  );
  expect(await savedPasskey(page)).toBeUndefined();
  await offer.getByRole("button", { name: "Not now", exact: true }).click();
  await lockAccount(page);
  const dock = await openAccountDock(page);
  await expect(dock.getByRole("button", { name: /^Unlock with / })).toHaveCount(
    0,
  );
  await passwordUnlock(page);
});

test("an iPhone's unlock says Face ID", async ({ browser }) => {
  test.setTimeout(180_000);
  const { defaultBrowserType: _, ...iPhone } = devices["iPhone 15"];
  const context = await browser.newContext(iPhone);
  const page = await context.newPage();
  try {
    await authenticator(page);
    await installPool(page, mock);
    await createAccount(page, { passkeyOffer: "keep" });
    const offer = accountDock(page);
    await offer
      .getByRole("button", { name: "Turn on Face ID", exact: true })
      .click();
    await expect(offer.getByText("Face ID unlock is on.")).toBeVisible();
    await offer.getByRole("button", { name: "Done", exact: true }).click();
    await lockAccount(page);
    const dock = await openAccountDock(page);
    await dock
      .getByRole("button", { name: "Unlock with Face ID", exact: true })
      .click();
    await expect(accountDock(page)).toHaveCount(0, { timeout: 30_000 });
  } finally {
    await context.close();
  }
});

test("declining the offer leaves the password only, and it isn't offered again", async ({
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
  await createAccount(page, { passkeyOffer: "keep" });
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
  await expect(accountDock(page)).toHaveCount(0, { timeout: 30_000 });
  const otherTab = (tab: Page) =>
    tab.getByRole("dialog", { name: "Account open in another tab" });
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
