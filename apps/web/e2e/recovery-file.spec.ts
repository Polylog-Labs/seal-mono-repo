import { expect, test, type Locator, type Page } from "./fixtures/test";
import { readFile, writeFile } from "node:fs/promises";
import { readRecoverySheet } from "@seal-pool/sdk";
import mock from "../test-support/fork-deployment.ts";
import { installPool, rpcUrl } from "./fixtures/seal-pool";
import { fundedSealPool } from "./fixtures/funded-pool";
import {
  accountDock,
  accountRestore,
  accountSignup,
  createAccount,
  checkPaperBackup,
  DEVICE_PASSWORD,
  openAccountDock,
  lockAccount,
  openPage,
  privateAddress,
  restoreAccount,
  setupCode,
  startAccount,
  unlockAccount,
} from "./fixtures/account-setup";

// Never persist recovery words or a PDF in test artifacts.
test.use({ trace: "off", screenshot: "off", video: "off" });

/** Drags a file from the desktop onto a drop target, as a person does. */
async function dropFile(target: Locator, path: string, name: string) {
  const data = (await readFile(path)).toString("base64");
  const transfer = await target.page().evaluateHandle(
    ({ data, name }) => {
      const transfer = new DataTransfer();
      const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
      transfer.items.add(new File([bytes], name));
      return transfer;
    },
    { data, name },
  );
  await target.dispatchEvent("dragover", { dataTransfer: transfer });
  await target.dispatchEvent("drop", { dataTransfer: transfer });
}

/** The restore steps in a browser that has never seen the account. */
async function restorePanel(page: Page, recoveryFile: string) {
  await page.route("**/api/market?kind=prices", (route) =>
    route.fulfill({
      json: { quotes: { USDC: { usd: 1, updatedAt: Date.now() } } },
    }),
  );
  await page.route("https://data-api.binance.vision/**", (route) =>
    route.abort(),
  );
  await installPool(page, mock);
  const words = await readRecoverySheet(await readFile(recoveryFile));
  const position = mock.walletDeployment!.positions.find(
    (p) => p.symbol === "USDC" && p.mode === "idle",
  )!.id;
  const shares = 25_000_000n;
  const note = await page.evaluate(
    async ({ words, position, config, shares }) => {
      const modulePath = "/src/stark-prover.ts";
      const { loadHelpers } = await import(/* @vite-ignore */ modulePath);
      const helpers = await loadHelpers();
      const opening = helpers.depositNote(
        words,
        BigInt(config.chainId),
        config.pool,
      );
      return {
        cm: helpers.noteCommitment(position, shares, opening.pre),
        hint: opening.depositHint,
      };
    },
    { words, position, config: mock, shares: shares.toString() },
  );
  await fundedSealPool(page, mock, BigInt(note.cm), {
    position,
    assets: shares,
    shares,
    salt: 0n,
    recoveryHash: note.hint,
  });
  const panel = await openAccountDock(page, accountRestore(page));
  await expect(
    panel.getByRole("heading", { name: "Restore your account" }),
  ).toBeVisible();
  return panel;
}

async function expectRestoredBalance(page: Page) {
  await openPage(page, "Overview");
  await expect(page.getByTestId("private-balance")).toHaveText(/^\$25\.00/, {
    timeout: 60_000,
  });
}

test("the PDF downloaded at setup passes the drag-in check and restores the account in a new browser, renamed or not", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  test.setTimeout(240_000);
  await installPool(page, mock);
  const { file, password } = await createAccount(page, { skipCheck: true });
  const sheet = await readFile(file);
  expect(sheet.subarray(0, 5).toString()).toBe("%PDF-");
  const text = sheet.toString("latin1");
  const host = new URL(mock.relayerUrl!).host.replaceAll(".", " . ");
  // Avoid printing the sheet in assertion diagnostics.
  expect(text.includes(host)).toBe(true);
  expect(/\/URI|\/JavaScript|\/Launch|https?:\/\//i.test(text)).toBe(false);
  const address = await privateAddress(page);

  // The backup check: the downloaded file dragged back in.
  await page
    .getByRole("button", { name: "Settings", exact: true })
    .first()
    .click();
  await page
    .getByRole("region", { name: "Account and backup" })
    .getByRole("button", { name: "Save and check", exact: true })
    .click();
  const check = accountDock(page);
  await expect(
    check.getByRole("heading", { name: "Check your recovery file" }),
  ).toBeVisible();
  await check
    .getByRole("button", { name: "No code? Choose a recovery file" })
    .click();
  await expect(
    check.getByLabel("Your recovery file", { exact: true }),
  ).toHaveAttribute("accept", /\.pdf/);
  await dropFile(check.locator(".file-picker"), file, "printout.pdf");
  await check
    .getByRole("button", { name: "Check recovery file", exact: true })
    .click();
  await expect(check.getByText("Your recovery file works.")).toBeVisible({
    timeout: 30_000,
  });
  await check.getByRole("button", { name: "Done", exact: true }).click();

  // A new browser: the very file restores the same account.
  const fresh = await browser.newContext({ baseURL });
  try {
    const restored = await fresh.newPage();
    const panel = await restorePanel(restored, file);
    await expect(
      panel.getByLabel("Your recovery file", { exact: true }),
    ).toHaveAttribute("accept", /\.pdf,application\/pdf/);
    await restoreAccount(restored, file, password, { opened: true });
    expect(await privateAddress(restored)).toBe(address);
    await expectRestoredBalance(restored);
  } finally {
    await fresh.close();
  }

  // The same file renamed (a browser's "(1)", another extension): read by content.
  const renamed = testInfo.outputPath("Recovery sheet (1).txt");
  await writeFile(renamed, await readFile(file));
  const again = await browser.newContext({ baseURL });
  try {
    const restored = await again.newPage();
    await restorePanel(restored, renamed);
    await restoreAccount(restored, renamed, DEVICE_PASSWORD, { opened: true });
    expect(await privateAddress(restored)).toBe(address);
    await expectRestoredBalance(restored);
  } finally {
    await again.close();
  }
});

test.describe("backup on a phone", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
  test("one reminder follows Receive into the address view and back", async ({
    page,
  }) => {
    await installPool(page, mock);
    const { create } = await startAccount(page);
    await create.getByRole("button", { name: "Do this later" }).tap();
    await openPage(page, "Shielded transfers");
    await page.getByRole("tab", { name: "Receive" }).tap();
    const notice = page.locator(".recovery-notice");
    await expect(notice).toHaveCount(1);
    await expect(notice).toBeVisible();
    await page.getByRole("button", { name: "My private address" }).tap();
    const address = page.getByRole("dialog", { name: "Your private address" });
    await expect(address).toBeVisible();
    await expect(notice).toHaveCount(1);
    await expect(notice).toBeInViewport();
    await notice.getByRole("button", { name: "Save and check" }).tap();
    const dock = accountDock(page);
    await expect(
      dock.getByRole("button", { name: "Show my recovery words" }),
    ).toBeVisible();
    await expect(notice).toHaveCount(0);
    await dock.getByRole("button", { name: "Back", exact: true }).tap();
    await expect(address).toBeVisible();
    await expect(notice).toHaveCount(1);
    await expect(notice).toBeVisible();
    await address.getByRole("button", { name: "Back", exact: true }).tap();
    await expect(notice).toHaveCount(1);
    await expect(notice).toBeVisible();
  });
});

test.describe("paper backup", () => {
  test("revealing words is optional and only a correct paper check clears the reminder", async ({
    page,
  }) => {
    let downloaded = false;
    page.on("download", () => {
      downloaded = true;
    });
    await installPool(page, mock);
    const { create } = await startAccount(page);
    const words = create.locator(".recovery-word");
    const show = create.getByRole("button", { name: "Show my recovery words" });
    await expect(words).toHaveCount(0);
    await show.click();
    await expect(words).toHaveCount(24);
    await page.evaluate(() => {
      Object.defineProperty(document, "hidden", {
        configurable: true,
        value: true,
      });
      document.dispatchEvent(new Event("visibilitychange"));
      Reflect.deleteProperty(document, "hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await expect(words).toHaveCount(0);
    await create.getByRole("button", { name: "Do this later" }).click();
    const notice = page.locator(".recovery-notice");
    await expect(notice).toBeVisible();
    await notice.getByRole("button", { name: "Save and check" }).click();
    await show.click();
    await checkPaperBackup(create);
    await expect(notice).toHaveCount(0);
    await lockAccount(page);
    await page.reload();
    await unlockAccount(page);
    await expect(notice).toHaveCount(0);
    expect(downloaded).toBe(false);
  });
});

test("skip without a download, then check the PDF from Receive without choosing a file", async ({
  page,
}) => {
  await installPool(page, mock);
  const dock = accountDock(page);
  const downloads: string[] = [];
  page.on("download", (d) => downloads.push(d.suggestedFilename()));
  await accountSignup(page).click();
  await dock
    .getByLabel("Device password", { exact: true })
    .fill(DEVICE_PASSWORD);
  await dock
    .getByLabel("Confirm device password", { exact: true })
    .fill(DEVICE_PASSWORD);
  await dock
    .getByRole("button", { name: "Create account", exact: true })
    .click();
  await expect(
    dock.getByRole("heading", { name: "Your account is ready" }),
  ).toBeVisible();
  await dock
    .getByRole("button", { name: "Do this later", exact: true })
    .click();
  await expect(dock).toHaveCount(0);
  await expect(
    page.getByRole("dialog", { name: "Shield", exact: true }),
  ).toHaveCount(0);
  expect(downloads).toHaveLength(0);
  const bell = page.getByRole("button", { name: /^Notifications/ });
  await bell.click();
  await expect(
    page.getByRole("dialog", { name: "Notifications" }),
  ).not.toContainText("Save your recovery file");
  await bell.click();
  const notice = page.locator(".recovery-notice");
  for (const tab of ["Shield", "Swap", "Shielded transfers", "Overview"]) {
    await openPage(page, tab);
    await expect(notice).toHaveCount(1);
    await expect(notice).toBeVisible();
  }
  await privateAddress(page);
  await expect(notice).toHaveCount(1);
  await expect(notice).toContainText("Back up your recovery words");
  await notice.getByRole("button", { name: "Save and check" }).click();
  const [pdf] = await Promise.all([
    page.waitForEvent("download"),
    dock.getByRole("button", { name: "Save recovery file" }).click(),
  ]);
  const code = await setupCode((await pdf.path())!);
  const field = dock.getByLabel("Setup code", { exact: true });
  await field.fill(code === "000000" ? "000001" : "000000");
  const confirm = dock.getByRole("button", { name: "Check recovery file" });
  await confirm.click();
  await expect(dock.getByRole("alert")).toContainText(
    "That code doesn’t match.",
  );
  await dock.getByRole("button", { name: "Close dialog" }).click();
  await expect(notice).toBeVisible();
  await notice.getByRole("button", { name: "Save and check" }).click();
  await expect(dock.locator("input[type=file]")).toHaveCount(0);
  await field.fill(code);
  await confirm.click();
  await expect(dock.getByText("Setup code confirmed.")).toBeVisible();
  await dock.getByRole("button", { name: "Done", exact: true }).click();
  await expect(notice).toHaveCount(0);
  await bell.click();
  await expect(
    page.getByRole("dialog", { name: "Notifications" }),
  ).not.toContainText("Save your recovery file");
  expect(downloads).toHaveLength(1);
});

test("a funded account keeps a visible reminder until checked and keeps its balance", async ({
  page,
}) => {
  await page.route("**/api/market?kind=prices", (route) =>
    route.fulfill({
      json: { quotes: { USDC: { usd: 1, updatedAt: Date.now() } } },
    }),
  );
  await page.route("https://data-api.binance.vision/**", (route) =>
    route.abort(),
  );
  await installPool(page, mock);
  const position = mock.walletDeployment.positions.find(
    (p) => p.symbol === "USDC" && p.mode === "idle",
  )!.id;
  const { commitment, password } = await page.evaluate(
    async ({ config, position }) => {
      const fixture = "/e2e/fixtures/funded-account.ts";
      const access = "/e2e/fixtures/account-access.ts";
      const { fundedAccountFixture } = await import(/* @vite-ignore */ fixture);
      const { FIXTURE_PASSWORD } = await import(/* @vite-ignore */ access);
      return {
        commitment: await fundedAccountFixture(config, position, "25000000"),
        password: FIXTURE_PASSWORD,
      };
    },
    { config: { ...mock, rpcUrl }, position },
  );
  await fundedSealPool(page, mock, BigInt(commitment));
  await page.reload();
  await unlockAccount(page, password);
  await expectRestoredBalance(page);
  const notice = page.locator(".main-column > .recovery-notice");
  await expect(notice).toHaveAttribute("role", "alert");
  await expect(notice).toHaveAccessibleName("Protect your funds");
  await expect(notice).toContainText("Back up your recovery words");
  await notice.getByRole("button", { name: "Save and check" }).click();
  const dock = accountDock(page);
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    dock.getByRole("button", { name: "Save recovery file" }).click(),
  ]);
  await dock
    .getByLabel("Setup code", { exact: true })
    .fill(await setupCode((await download.path())!));
  await dock.getByRole("button", { name: "Check recovery file" }).click();
  await dock.getByRole("button", { name: "Done", exact: true }).click();
  await expect(dock).toHaveCount(0);
  await expect(notice).toHaveCount(0);
  await expectRestoredBalance(page);
});
