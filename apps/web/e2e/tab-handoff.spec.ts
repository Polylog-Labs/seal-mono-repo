import { expect, test, type Page } from "./fixtures/test";
import mock from "../test-support/fork-deployment.ts";
import { accountWallet } from "./fixtures/account-wallet";
import { installPool } from "./fixtures/seal-pool";
import {
  accountDock,
  createAccount,
  privateAddress,
} from "./fixtures/account-setup";

/**
 * One account, several tabs: only one tab holds it, and "Open in this tab" always works. Every tab
 * shares the unlock until the auto-lock delay passes with no activity in any of them.
 */

const otherTab = (page: Page) =>
  page.getByRole("dialog", { name: "Account open in another tab" });

/** The private address from Overview, where the account's sync shows it is open. */
async function addressOf(page: Page) {
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("button", { name: "Overview", exact: true })
    .click();
  return privateAddress(page);
}

/** A new tab finds the account open in another: it moves here without the password. */
async function openHere(page: Page) {
  await otherTab(page)
    .getByRole("button", { name: "Open in this tab" })
    .click();
  await expect(otherTab(page)).toHaveCount(0);
  await expect(accountDock(page)).toHaveCount(0);
}

test("Open in this tab moves the account back and forth between two tabs", async ({
  page,
  context,
}) => {
  await accountWallet(context);
  await installPool(page, mock);
  await createAccount(page);
  const address = await privateAddress(page);
  const next = await context.newPage();
  await installPool(next, mock);
  await openHere(next);
  await expect(otherTab(page)).toBeVisible();
  for (const [here, there] of [
    [page, next],
    [next, page],
    [page, next],
  ] as const) {
    await otherTab(here)
      .getByRole("button", { name: "Open in this tab" })
      .click();
    await expect(otherTab(here)).toHaveCount(0);
    await expect(otherTab(there)).toBeVisible();
    expect(await addressOf(here)).toBe(address);
  }
});

test("Open in this tab asks for the password once the delay has passed with nobody in either tab", async ({
  page,
  context,
}) => {
  await accountWallet(context);
  await page.clock.install();
  await installPool(page, mock);
  const { password } = await createAccount(page);
  const address = await privateAddress(page);
  const next = await context.newPage();
  await installPool(next, mock);
  await openHere(next);
  await expect(otherTab(page)).toBeVisible();
  // The account has synced in the second tab: nothing in progress there to defer the lock.
  await expect(
    next.getByRole("button", { name: "Refresh balances", exact: true }),
  ).toBeVisible({ timeout: 60_000 });
  // Longer than the auto-lock delay, with no input in any tab (the clock is the whole
  // browser's): the tab holding the account locks at its next check, and this tab's unlock is
  // over too.
  for (let step = 0; step < 5; step++) await page.clock.fastForward("05:00");
  await expect(next.getByTestId("private-balance")).toHaveText(
    "Balance locked",
    { timeout: 45_000 },
  );
  await otherTab(page)
    .getByRole("button", { name: "Open in this tab" })
    .click();
  await expect(otherTab(page)).toHaveCount(0);
  const dock = accountDock(page);
  await expect(
    dock.getByRole("heading", { name: "Unlock your account" }),
  ).toBeVisible();
  await dock.getByLabel("Device password", { exact: true }).fill(password);
  await dock.getByRole("button", { name: "Unlock", exact: true }).click();
  await expect(accountDock(page)).toHaveCount(0, { timeout: 30_000 });
  expect(await addressOf(page)).toBe(address);
});

test("a tab that can't answer (frozen in the background) can't keep the account", async ({
  page,
  context,
}) => {
  await accountWallet(context);
  // As a frozen or suspended tab: it holds the account but never hears "let go".
  await page.addInitScript(() => {
    const Channel = window.BroadcastChannel;
    window.BroadcastChannel = class extends Channel {
      constructor(name: string) {
        super(
          name === "seal:account-handoff" ? `muted:${Math.random()}` : name,
        );
      }
    };
  });
  await installPool(page, mock);
  await createAccount(page);
  const address = await privateAddress(page);
  const next = await context.newPage();
  await installPool(next, mock);
  await openHere(next);
  expect(await addressOf(next)).toBe(address);
  // The first tab knows it no longer holds the account, and stops saving.
  await expect(otherTab(page)).toBeVisible();
  // And taking it back works the same way, though the other tab is never asked.
  await otherTab(page)
    .getByRole("button", { name: "Open in this tab" })
    .click();
  await expect(otherTab(page)).toHaveCount(0);
  await expect(otherTab(next)).toBeVisible();
  expect(await addressOf(page)).toBe(address);
});
