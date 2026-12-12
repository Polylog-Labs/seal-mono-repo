import { expect, test, type Locator, type Page } from "./fixtures/test";
import { readFile, writeFile } from "node:fs/promises";
import { readRecoverySheet } from "@seal-pool/sdk";
import mock from "../test-support/fork-deployment.ts";
import { installPool } from "./fixtures/seal-pool";
import { fundedSealPool } from "./fixtures/funded-pool";
import {
  accountDock,
  createAccount,
  DEVICE_PASSWORD,
  openAccountDock,
  openPage,
  privateAddress,
  restoreAccount,
} from "./fixtures/account-setup";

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
  const dock = await openAccountDock(page);
  await dock
    .getByRole("button", { name: /Restore with recovery words/ })
    .click();
  const panel = accountDock(page);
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
