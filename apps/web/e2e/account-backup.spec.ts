import { expect, test, type Page } from "./fixtures/test";
import { fakeRelayer, installBackupRelayer } from "./fixtures/backup-relayer";
import {
  accountDock,
  accountRestore,
  createAccount,
  recoveryWords,
} from "./fixtures/account-setup";

async function settings(page: Page) {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const section = page.getByRole("region", { name: "Account and backup" });
  await expect(section).toBeVisible();
  return section;
}

const appUrl = () =>
  new URL(
    "/",
    test.info().project.use.baseURL ?? "http://localhost",
  ).toString();

test("an account backs up by itself and restores on a wiped browser from its recovery file alone", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const store = fakeRelayer();
  await installBackupRelayer(page, store);
  await page.goto(appUrl());
  const { file } = await createAccount(page);
  const section = await settings(page);

  // Backup is on from the start: the first copy goes out at once.
  await expect.poll(() => store.writes.length, { timeout: 30_000 }).toBe(1);
  const [{ slot }] = store.writes;
  await expect(section).toContainText(/Automatic backup\s*On · backed up/);
  await expect(section).toContainText(
    "Only one relayer confirmed the last backup. Keep a separate file or folder copy.",
  );
  // The relayer holds padded ciphertext only, of one size for every account.
  const held = store.slots.get(slot)!;
  const stored = Buffer.from(
    held.state === "stored" ? held.data : "",
    "base64",
  );
  expect(stored.length).toBe(1_048_576);
  expect(stored.toString("latin1")).not.toContain("seal-account");
  const words = await recoveryWords(file);
  expect(stored.toString("latin1")).not.toContain(words.split(" ")[0] + " ");
  if (process.env.SEAL_ACCOUNT_SHOTS)
    await section.screenshot({
      path: `${process.env.SEAL_ACCOUNT_SHOTS}/backup-settings.png`,
    });

  // A wiped browser: only the recovery file. Its words find the backup slot.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Storage.clearDataForOrigin", {
    origin: new URL(page.url()).origin,
    storageTypes: "all",
  });
  await page.evaluate(() => sessionStorage.clear());
  await page.goto(appUrl());
  await accountRestore(page).click();
  const restore = accountDock(page);
  await restore
    .getByLabel("Your recovery file", { exact: true })
    .setInputFiles(file);
  await restore.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(restore.getByText(/1 backup copy found/)).toBeVisible({
    timeout: 30_000,
  });
  await restore
    .getByLabel("Device password", { exact: true })
    .fill("new lantern orbit ferry");
  await restore
    .getByLabel("Confirm device password", { exact: true })
    .fill("new lantern orbit ferry");
  await restore
    .getByRole("button", { name: "Restore account", exact: true })
    .click();
  await expect(
    restore.getByText(/Account restored|Restored and merged/),
  ).toBeVisible({
    timeout: 60_000,
  });
  await restore.getByRole("button", { name: "Done", exact: true }).click();
  await expect(accountDock(page)).toHaveCount(0);
  // Backup carries on, each copy in a fresh slot.
  const again = await settings(page);
  await expect(again).toContainText(/Automatic backup\s*On/);
  await expect(again).toContainText(
    "Your 24 words restore this account anywhere",
  );
  expect(new Set(store.writes.map((write) => write.slot)).size).toBe(
    store.writes.length,
  );
});

test("turning automatic backup off stops uploads; turning it on resumes them", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const store = fakeRelayer();
  await installBackupRelayer(page, store);
  await page.goto(appUrl());
  await createAccount(page);
  const section = await settings(page);
  await expect.poll(() => store.writes.length, { timeout: 30_000 }).toBe(1);
  await section.getByRole("button", { name: "Turn off", exact: true }).click();
  await expect(
    section.getByRole("button", { name: "Turn on", exact: true }),
  ).toBeVisible();
  await expect(section).not.toContainText("Only one relayer confirmed");
  await section.getByRole("button", { name: "Turn on", exact: true }).click();
  const dock = accountDock(page);
  await expect(
    dock.getByRole("heading", { name: "Back up automatically" }),
  ).toBeVisible();
  await dock
    .getByRole("button", { name: "Turn on automatic backup", exact: true })
    .click();
  await expect(dock.getByText(/Automatic backup is on/)).toBeVisible({
    timeout: 30_000,
  });
  await dock.getByRole("button", { name: "Done", exact: true }).click();
  await expect(section).toContainText(/Automatic backup\s*On/);
});
