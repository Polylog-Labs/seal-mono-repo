import { expect, test, type Page } from "./fixtures/test";
import { readFile } from "node:fs/promises";
import mock from "../test-support/fork-deployment.ts";
import { installPool } from "./fixtures/seal-pool";
import {
  accountDock,
  clearSiteData,
  createAccount,
  openAccountDock,
  openPage,
  privateAddress,
  recoveryWords,
  restoreAccount,
  shot,
  unlockAccount,
} from "./fixtures/account-setup";

/**
 * The deployment's relayer (installPool answers it with 404). The app reads only its public offers
 * and order book from it, and sends it nothing of the account.
 */
const relayer = new URL(mock.relayerUrl!).origin;
const publicRead = (text: string) =>
  ["/relay/info", "/archive/backup/info"].some(
    (path) => text === relayer + path,
  ) || /^\/relay\/intents\?after=\d+$/.test(text.slice(relayer.length));

/**
 * Nothing in the account path may leave the browser. Public market prices
 * (unrelated to accounts), the stubbed pool RPC and the stubbed relayer's public
 * info are the only requests allowed, and no request may carry the password or
 * any part of the account file.
 */
function watchNetwork(page: Page) {
  const requests: { host: string; text: string }[] = [];
  page.on("request", (request) =>
    requests.push({
      host: new URL(request.url()).hostname,
      text: request.url() + (request.postData() ?? ""),
    }),
  );
  return (secrets: string[]) => {
    const allowed = [
      "127.0.0.1",
      "localhost",
      "position-rpc.example.test",
      "data-api.binance.vision",
      "api.coingecko.com",
    ];
    expect(
      requests.filter(
        ({ host, text }) =>
          !allowed.includes(host) &&
          !(host === new URL(relayer).hostname && publicRead(text)),
      ),
    ).toEqual([]);
    for (const secret of secrets)
      expect(requests.filter(({ text }) => text.includes(secret))).toEqual([]);
  };
}
const appUrl = (page: Page, query = "") =>
  `${new URL(page.url()).origin}/${query}`;
/** Settings, opened in the app. */
async function settings(page: Page) {
  await page
    .getByRole("button", { name: "Settings", exact: true })
    .first()
    .click();
  const section = page.getByRole("region", { name: "Account and backup" });
  await expect(section).toBeVisible();
  return section;
}
// Screenshots: SEAL_ACCOUNT_SHOTS=dir SEAL_ACCOUNT_WIDTHS=1440,390 SEAL_ACCOUNT_THEMES=light,dark
const widths = (process.env.SEAL_ACCOUNT_WIDTHS ?? "1440")
  .split(",")
  .map(Number);
const themes = (process.env.SEAL_ACCOUNT_THEMES ?? "light").split(",");

for (const width of widths)
  for (const theme of themes)
    test(`create, required download, verify, lock, clear site data and restore at ${width}px ${theme}`, async ({
      page,
    }) => {
      test.setTimeout(180_000);
      await page.setViewportSize({ width, height: width < 760 ? 844 : 900 });
      // "System" appearance follows the device, through clears and reloads.
      await page.emulateMedia({
        colorScheme: theme === "dark" ? "dark" : "light",
      });
      const checkNetwork = watchNetwork(page);
      await installPool(page, mock);
      // First visit: nothing saved here, so the dock offers create or restore.
      const start = await openAccountDock(page);
      await expect(start).toHaveAttribute("aria-modal", "false");
      await expect(
        start.getByRole("button", { name: /Restore with recovery words/ }),
      ).toBeVisible();
      await shot(page, "0-start");
      const { password, file } = await createAccount(page, {
        opened: true,
        shots: true,
      });
      // The recovery file: a static PDF with the 24 words, nothing that loads from anywhere.
      const text = await readFile(file, "latin1");
      expect(text.startsWith("%PDF-")).toBe(true);
      expect(text).not.toMatch(
        /<script|<img|<link|https?:\/\/|\/URI|\/JavaScript|\/Launch/i,
      );
      expect(text).toContain(
        "Anyone with this file or these words controls your funds",
      );
      const words = await recoveryWords(file);
      expect(text).not.toContain(password);
      const address = await privateAddress(page);

      // A reload inside the auto-lock delay keeps the account open, with no password.
      await page.reload();
      await openPage(page, "Overview");
      expect(await privateAddress(page)).toBe(address);

      const section = await settings(page);
      await expect(section).toContainText(
        "Your 24 words restore this account anywhere",
      );
      await section.evaluate((element) =>
        window.scrollTo(0, element.getBoundingClientRect().top + scrollY - 80),
      );
      await shot(page, "8-settings");
      await section.getByRole("button", { name: "Lock", exact: true }).click();
      await expect(section).toContainText("Account locked");
      await page.goto(appUrl(page));
      // A saved, locked account says so; it never looks like a new user.
      await expect(
        page
          .locator(".peace-card")
          .getByRole("heading", { name: "Unlock your account." }),
      ).toBeVisible();
      await expect(page.getByTestId("private-balance")).toHaveText(
        "Balance locked",
      );
      await expect(
        page.getByRole("heading", {
          name: "Deposit assets to start using your shielded account",
        }),
      ).toHaveCount(0);
      const locked = await openAccountDock(
        page,
        page.getByRole("button", { name: "Unlock account", exact: true }),
      );
      await expect(
        locked.getByRole("heading", { name: "Unlock your account" }),
      ).toBeVisible();
      await shot(page, "9-unlock");
      await locked.getByRole("button", { name: "Close dialog" }).click();
      await unlockAccount(page, password);
      expect(await privateAddress(page)).toBe(address);

      // Clear everything this origin stored, like a browser's "Clear site data".
      await clearSiteData(page);
      await page.reload();
      const empty = await openAccountDock(page);
      await expect(
        empty.getByRole("button", { name: /Create a new account/ }),
      ).toBeVisible();
      await restoreAccount(page, file, password, { opened: true, shots: true });
      expect(await privateAddress(page)).toBe(address);
      // Neither the words nor the device password ever leave the browser.
      checkNetwork([
        password,
        encodeURIComponent(password),
        words,
        encodeURIComponent(words),
        words.split(" ").slice(0, 3).join(" "),
      ]);
    });

test("the recovery file restores on another origin; a damaged or foreign file is refused", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(180_000);
  await installPool(page, mock);
  const { file } = await createAccount(page);
  const address = await privateAddress(page);
  // Same app on another origin: it shares nothing with the first but the recovery file.
  const other = new URL(baseURL!);
  other.hostname = other.hostname === "localhost" ? "127.0.0.1" : "localhost";
  const fresh = await browser.newContext({ baseURL: other.origin });
  try {
    const mirror = await fresh.newPage();
    await installPool(mirror, mock);
    expect(new URL(mirror.url()).origin).toBe(other.origin);
    const dock = await openAccountDock(mirror);
    await dock
      .getByRole("button", { name: /Restore with recovery words/ })
      .click();
    const panel = accountDock(mirror);
    const text = await readFile(file, "latin1");
    const words = (await recoveryWords(file)).split(" ");
    // One word changed, everywhere the file holds the words: the checksum fails, so nothing is
    // derived from it.
    await panel
      .getByLabel("Your recovery file", { exact: true })
      .setInputFiles({
        name: "damaged.pdf",
        mimeType: "application/pdf",
        buffer: Buffer.from(
          text.replaceAll(
            words.join(" "),
            [
              ...words.slice(0, 23),
              words[0] === "zoo" ? "abandon" : "zoo",
            ].join(" "),
          ),
          "latin1",
        ),
      });
    await panel.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(panel.getByRole("alert")).toContainText(
      "valid recovery phrase",
    );
    await panel
      .getByLabel("Your recovery file", { exact: true })
      .setInputFiles({
        name: "notes.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("not a recovery file"),
      });
    await panel.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(panel.getByRole("alert")).toContainText("24 words");
    await restoreAccount(mirror, file, undefined, { opened: true });
    expect(await privateAddress(mirror)).toBe(address);
  } finally {
    await fresh.close();
  }
});

// At an IP address (127.0.0.1) a passkey can't be made, so passkey unlock is hidden
// (passkey-unlock.spec.ts tests it at localhost).
test("typed words restore too; at an IP address Settings offers no passkey, only the device password", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await installPool(page, mock);
  const { file, password } = await createAccount(page);
  const address = await privateAddress(page);
  const section = await settings(page);
  await expect(section).toContainText("Device password");
  await expect(section).not.toContainText(/passkey/i);
  await section.getByRole("button", { name: "Lock", exact: true }).click();
  const unlock = await openAccountDock(
    page,
    section.getByRole("button", { name: /Unlock/ }),
  );
  await expect(unlock).not.toContainText(/passkey/i);
  await unlock.getByLabel("Device password", { exact: true }).fill(password);
  await unlock.getByRole("button", { name: "Unlock", exact: true }).click();
  await expect(accountDock(page)).toHaveCount(0, { timeout: 30_000 });
  // Typed words, on a cleared device.
  await clearSiteData(page);
  await page.goto(appUrl(page));
  const dock = await openAccountDock(page);
  await dock
    .getByRole("button", { name: /Restore with recovery words/ })
    .click();
  const panel = accountDock(page);
  await panel
    .getByRole("button", { name: "Type the words instead", exact: true })
    .click();
  const words = await recoveryWords(file);
  await panel
    .getByLabel("Your 24 recovery words, in order")
    .fill(words.toUpperCase());
  await panel.getByRole("button", { name: "Continue", exact: true }).click();
  await panel
    .getByLabel("Device password", { exact: true })
    .fill("another quiet lantern harbor");
  await panel
    .getByLabel("Confirm device password", { exact: true })
    .fill("another quiet lantern harbor");
  await panel
    .getByRole("button", { name: "Restore account", exact: true })
    .click();
  await panel.getByRole("button", { name: "Done", exact: true }).click();
  expect(await privateAddress(page)).toBe(address);
});
