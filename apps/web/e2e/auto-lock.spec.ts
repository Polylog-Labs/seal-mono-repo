import { chromium, expect, test, type Page } from "./fixtures/test";
import mock from "../test-support/fork-deployment.ts";
import { installPool } from "./fixtures/seal-pool";
import {
  accountDock,
  createAccount,
  lockedAccount,
  openPage,
  privateAddress,
  unlockAccount,
} from "./fixtures/account-setup";

/**
 * The account stays open until the person stops using SEAL: a reload or a new tab keeps it, the
 * auto-lock delay with no activity in any tab ends it, and Lock ends it in every tab. The unlock
 * lives only in memory (the tabs and the unlock service worker): quitting the browser ends it, and
 * a page of another build never receives it.
 */

/**
 * The open account's private address, once the Overview shows it synced.
 */
async function addressOf(page: Page) {
  await expect(otherTab(page)).toHaveCount(0);
  await expect(accountDock(page)).toHaveCount(0);
  await openPage(page, "Overview");
  const address = await privateAddress(page);
  await openPage(page, "Overview");
  return address;
}
/** The Overview says the account is locked. */
async function locked(page: Page) {
  await openPage(page, "Overview");
  await expect(lockedAccount(page)).toBeVisible();
}
const otherTab = (page: Page) =>
  lockedAccount(page).filter({
    has: page.getByRole("button", { name: "Open in this tab" }),
  });
async function settings(page: Page) {
  await page
    .getByRole("button", { name: "Settings", exact: true })
    .first()
    .click();
  const section = page.getByRole("region", { name: "Account and backup" });
  await expect(section).toBeVisible();
  return section;
}

/** What the browser keeps on disk for the site, and the unlock worker it registered. */
async function disk(page: Page) {
  return page.evaluate(async () => {
    const keys: string[] = [];
    const names = (await indexedDB.databases()).map((db) => db.name!);
    for (const name of names) {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(name);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      for (const store of db.objectStoreNames) {
        const values = await new Promise<unknown[]>((resolve, reject) => {
          const request = db.transaction(store).objectStore(store).getAll();
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        for (const value of values)
          if (value instanceof CryptoKey) keys.push(`${name}/${store}`);
      }
      db.close();
    }
    return {
      databases: names,
      cryptoKeys: keys,
      session: { ...sessionStorage },
      local: { ...localStorage },
      worker:
        (await navigator.serviceWorker.getRegistration("/unlock-worker/"))
          ?.active?.scriptURL ?? null,
      controlled: navigator.serviceWorker.controller !== null,
    };
  });
}

test("the unlock lives in memory: a reload of the only tab stays open, nothing on disk opens it, and a reopened browser asks for the password", async ({}, testInfo) => {
  test.setTimeout(240_000);
  const profile = testInfo.outputPath("profile");
  const launch = () =>
    chromium.launchPersistentContext(profile, {
      baseURL: testInfo.project.use.baseURL,
      viewport: { width: 1440, height: 1050 },
    });
  let browser = await launch();
  let page = browser.pages()[0] ?? (await browser.newPage());
  await installPool(page, mock);
  const { password } = await createAccount(page);
  const address = await privateAddress(page);

  // Disk holds no key, wrapped key or ciphertext; the unlock worker of this build is running.
  const stored = await disk(page);
  expect(stored.databases).not.toContain("seal-account-unlock-v2");
  expect(stored.cryptoKeys).toEqual([]);
  expect(Object.keys(stored.session)).toEqual(["seal:unlock-account:v1"]);
  expect(JSON.stringify([stored.session, stored.local])).not.toMatch(
    /ciphertext/,
  );
  expect(stored.worker).toMatch(/\/unlock-worker\.js\?build=/);

  // The only tab reloads: the worker hands the key back, no password.
  await page.reload();
  expect(await addressOf(page)).toBe(address);
  expect((await disk(page)).controlled).toBe(false);

  // The browser quits with the account open, then reopens the same profile and restores the
  // tab's sessionStorage: nothing that opens the account is left.
  const session = (await disk(page)).session;
  await browser.close();
  browser = await launch();
  page = browser.pages()[0] ?? (await browser.newPage());
  await page.addInitScript((saved) => {
    for (const [key, value] of Object.entries(saved))
      if (sessionStorage.getItem(key) === null)
        sessionStorage.setItem(key, value);
  }, session);
  await installPool(page, mock);
  await locked(page);
  await unlockAccount(page, password);
  expect(await addressOf(page)).toBe(address);
  await browser.close();
});

test("a reload into another build asks for the password, and the worker drops the key", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await installPool(page, mock);
  const { password } = await createAccount(page);
  const address = await privateAddress(page);
  await page.reload();
  expect(await addressOf(page)).toBe(address);

  // A new release: the same page, now naming another build (as a stale tab's reload would load).
  const release = (route: Parameters<Parameters<Page["route"]>[1]>[0]) =>
    route.fetch().then(async (response) =>
      route.fulfill({
        response,
        body: (await response.text()).replace(
          "<head>",
          '<head><meta name="seal-build" content="next-release">',
        ),
      }),
    );
  // The mock RPC also uses "/" and can still be syncing after signup.
  const origin = new URL(page.url()).origin;
  const document = (url: URL) => url.origin === origin && url.pathname === "/";
  await page.route(document, release);
  await page.reload();
  await locked(page);
  // Back on the first build, nothing was kept for it either: the worker dropped the key.
  await page.unroute(document, release);
  await page.reload();
  await locked(page);
  await unlockAccount(page, password);
  expect(await addressOf(page)).toBe(address);
});

test("a stale tab's reload into a new release asks for the password, even when the new page claims the old build", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await installPool(page, mock);
  const { password } = await createAccount(page);
  const address = await privateAddress(page);
  await page.reload();
  expect(await addressOf(page)).toBe(address);

  // A code file of the old release is gone (stale-release.ts): the tab reloads into the new one.
  // The page that loads here names the same build, as code that lies about its build would.
  await Promise.all([
    page.waitForEvent("load"),
    page.evaluate(() =>
      window.dispatchEvent(
        new Event("vite:preloadError", { cancelable: true }),
      ),
    ),
  ]);
  await locked(page);
  await unlockAccount(page, password);
  expect(await addressOf(page)).toBe(address);
});

test("a reload keeps the account open; the delay with no activity locks it, and then a reload asks for the password", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await page.clock.install();
  await installPool(page, mock);
  const { password } = await createAccount(page);
  const address = await privateAddress(page);

  // A reload inside the delay: open, with no password.
  await page.reload();
  expect(await addressOf(page)).toBe(address);

  // Activity pushes the deadline out: 30 minutes in all, never 20 without input.
  for (let step = 0; step < 3; step++) {
    await page.clock.fastForward("10:00");
    await page.mouse.move(200 + step * 40, 300);
  }
  await page.reload();
  expect(await addressOf(page)).toBe(address);

  // 20 minutes (the default) with no sign of the person: locked, here and after a reload.
  await page.clock.fastForward("20:30");
  await locked(page);
  await page.reload();
  await locked(page);
  await unlockAccount(page, password);
  expect(await addressOf(page)).toBe(address);

  // A shorter delay chosen in Settings applies at once.
  const section = await settings(page);
  await section.getByRole("radio", { name: "5 min", exact: true }).click();
  await expect(
    section.getByRole("radio", { name: "5 min", exact: true }),
  ).toHaveAttribute("aria-checked", "true");
  await page.clock.fastForward("05:30");
  await expect(section).toContainText("Account locked");
});

test("a new tab opens without the password; activity in either tab keeps both; Lock in one locks every tab", async ({
  page,
  context,
}) => {
  test.setTimeout(240_000);
  await page.clock.install();
  await installPool(page, mock);
  const { password } = await createAccount(page);
  const address = await privateAddress(page);

  await openPage(page, "Overview");
  // A second tab: the account is open in the first, and moves here without a password.
  const next = await context.newPage();
  await installPool(next, mock);
  await expect(otherTab(next)).toBeVisible();
  await otherTab(next)
    .getByRole("button", { name: "Open in this tab" })
    .click();
  await expect(otherTab(next)).toHaveCount(0);
  await expect(accountDock(next)).toHaveCount(0);
  expect(await addressOf(next)).toBe(address);
  await expect(otherTab(page)).toBeVisible();

  // Longer than the delay, with the person active in the second tab only (the clock is the whole
  // browser's): the first tab's unlock still counts, so the account moves back at once.
  for (let step = 0; step < 5; step++) {
    await page.clock.fastForward("05:00");
    await next.mouse.move(300 + step * 30, 400);
  }
  // (The other tab may be syncing for a moment: it says so, and the next try moves it.)
  await openPage(page, "Overview");
  await expect(async () => {
    await otherTab(page)
      .getByRole("button", { name: "Open in this tab" })
      .click();
    await expect(otherTab(page)).toHaveCount(0, { timeout: 2_000 });
  }).toPass({ timeout: 60_000 });
  await expect(accountDock(page)).toHaveCount(0);
  expect(await addressOf(page)).toBe(address);
  await expect(otherTab(next)).toBeVisible();

  // Lock in the first tab: the second can't take the account without the password.
  const section = await settings(page);
  await section.getByRole("button", { name: "Lock", exact: true }).click();
  await expect(section).toContainText("Account locked");
  await openPage(next, "Overview");
  await otherTab(next)
    .getByRole("button", { name: "Open in this tab" })
    .click();
  await expect(
    lockedAccount(next).getByRole("heading", { name: "Welcome back" }),
  ).toBeVisible();
  // A reload of either tab stays locked.
  await page.reload();
  await locked(page);
  await lockedAccount(next)
    .getByLabel("Device password", { exact: true })
    .fill(password);
  await lockedAccount(next)
    .getByRole("button", { name: "Unlock", exact: true })
    .click();
  await expect(lockedAccount(next)).toHaveCount(0, { timeout: 30_000 });
  expect(await addressOf(next)).toBe(address);
});

test("an action the person waits on never auto-locks, in any tab: the delay starts again once it ends", async ({
  page,
  context,
}) => {
  test.setTimeout(240_000);
  await page.clock.install();
  await installPool(page, mock);
  await createAccount(page);
  await privateAddress(page);
  const unlockShared = (tab: Page) =>
    tab.evaluate(() => localStorage.getItem("seal:unlock-shared:v1"));
  expect(await unlockShared(page)).not.toBeNull();
  /** `minutes` pass a minute at a time, as a background tab's timers run. */
  const pass = async (minutes: number) => {
    for (let minute = 0; minute < minutes; minute++)
      await page.clock.fastForward("01:00");
  };
  // A long action, as a group of payments proved and sent one after another: the app's own
  // marker for work the person waits on (account-session.ts), held until the test ends it. Proofs
  // can't stand in here: each has its own timeout on the page's clock.
  await page.evaluate(async () => {
    const session = await import("/src/account-session.ts");
    (window as unknown as { endWork: () => void }).endWork =
      session.startWork();
  });

  // 25 minutes with no input, past the 20-minute default: the account stays open, here and for a
  // new tab, which takes the unlock without the password.
  await pass(25);
  expect(await unlockShared(page)).not.toBeNull();
  await expect(accountDock(page)).toHaveCount(0);
  const next = await context.newPage();
  await installPool(next, mock);
  await expect(otherTab(next)).toBeVisible();
  await next.close();

  // It ends: the delay runs from then, not from the last input.
  await page.evaluate(() =>
    (window as unknown as { endWork: () => void }).endWork(),
  );
  await pass(19);
  expect(await unlockShared(page)).not.toBeNull();
  await page.clock.fastForward("01:30");
  await expect.poll(() => unlockShared(page)).toBeNull();
  await locked(page);
});
