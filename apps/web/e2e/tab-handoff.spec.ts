import { expect, test, type Page } from "./fixtures/test";
import mock from "../test-support/fork-deployment.ts";
import { accountWallet } from "./fixtures/account-wallet";
import { installPool } from "./fixtures/seal-pool";
import {
  accountDock,
  createAccount,
  lockAccount,
  lockedAccount,
  openPage,
  privateAddress,
} from "./fixtures/account-setup";

/**
 * One account, several tabs: only one tab holds it, and "Open in this tab" always works. Every tab
 * shares the unlock until the auto-lock delay passes with no activity in any of them.
 */

const otherTab = (page: Page) =>
  lockedAccount(page).filter({
    has: page.getByRole("button", { name: "Open in this tab" }),
  });

/** The private address from Overview, where the account's sync shows it is open. */
async function addressOf(page: Page) {
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("button", { name: "Overview", exact: true })
    .click();
  const address = await privateAddress(page);
  await openPage(page, "Overview");
  return address;
}

/** A new tab finds the account open in another: it moves here without the password. */
async function openHere(page: Page) {
  const action = page.getByRole("button", { name: "Open in this tab" });
  await expect(action).toHaveCount(1);
  await expect(lockedAccount(page)).toContainText("Open in this tab");
  await expect(
    page.getByRole("dialog", { name: "Account open in another tab" }),
  ).toHaveCount(0);
  await action.click();
  await expect(otherTab(page)).toHaveCount(0);
  await expect(accountDock(page)).toHaveCount(0);
}

test("a busy tab keeps the unlock error in the card without moving the wave", async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 1655, height: 980 });
  await installPool(page, mock);
  const { password } = await createAccount(page);
  const lock = await page.evaluate(
    async () =>
      (await navigator.locks.query()).held?.find(({ name }) =>
        name?.startsWith("seal:account:v1:"),
      )?.name,
  );
  expect(lock).toBeTruthy();
  await lockAccount(page);
  const other = await context.newPage();
  await installPool(other, mock);
  // Hold a real browser lock with a deterministic busy reply, as during a submission.
  await other.evaluate(
    (name) =>
      new Promise<void>((ready) => {
        void navigator.locks.request(
          name,
          () =>
            new Promise<void>(() => {
              const channel = new BroadcastChannel("seal:account-handoff");
              channel.onmessage = ({ data }) => {
                if (data.type === "request" && data.account === name)
                  channel.postMessage({ type: "busy", request: data.request });
              };
              ready();
            }),
        );
      }),
    lock!,
  );
  const card = lockedAccount(page);
  const wave = page.locator(".locked-account-wave");
  await expect(wave).toBeVisible();
  const before = await wave.boundingBox();
  await card.getByLabel("Device password", { exact: true }).fill(password);
  const unlock = card.getByRole("button", { name: "Unlock", exact: true });
  await unlock.click();
  await expect(card.getByRole("alert")).toContainText(
    "The other tab is saving or submitting.",
  );
  await expect(
    page.getByRole("dialog", { name: "Request status" }),
  ).toHaveCount(0);
  expect(await wave.boundingBox()).toEqual(before);
  await other.close();
  await unlock.click();
  await expect(card).toHaveCount(0);
});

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
  await openPage(page, "Overview");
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
  const unlock = page
    .getByRole("banner")
    .getByRole("button", { name: "Unlock", exact: true });
  await expect(unlock).toBeVisible();
  // The account has synced in the second tab: nothing in progress there to defer the lock.
  await expect(
    next.getByRole("button", { name: "Refresh balances", exact: true }),
  ).toBeVisible({ timeout: 60_000 });
  // Longer than the auto-lock delay, with no input in any tab (the clock is the whole
  // browser's): the tab holding the account locks at its next check, and this tab's unlock is
  // over too.
  for (let step = 0; step < 5; step++) await page.clock.fastForward("05:00");
  await expect(lockedAccount(next)).toBeVisible({ timeout: 45_000 });
  await unlock.click();
  await expect(otherTab(page)).toHaveCount(0);
  // This tab is on Transfers, where the form opens beside the page.
  const dock = accountDock(page);
  await dock.getByLabel("Device password", { exact: true }).fill(password);
  await dock.getByRole("button", { name: "Unlock", exact: true }).click();
  await expect(dock).toHaveCount(0, { timeout: 30_000 });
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
  await openPage(page, "Overview");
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

test("a handoff never inserts a notice above Shield or blocks browsing", async ({
  page,
  context,
}) => {
  await accountWallet(context);
  await installPool(page, mock);
  await createAccount(page);
  const address = await privateAddress(page);
  await openPage(page, "Shield");
  const next = await context.newPage();
  await installPool(next, mock);
  await openHere(next);
  await expect(
    page
      .getByRole("banner")
      .getByRole("button", { name: "Unlock", exact: true }),
  ).toBeVisible();
  for (const tab of [page, next]) {
    await openPage(tab, "Shield");
    await expect(
      tab
        .locator(".shield-card")
        .getByRole("heading", { name: "Shield", exact: true }),
    ).toBeVisible();
    await expect(
      tab.getByText(
        /account open in another tab|you can continue here|this account is now open in another tab/i,
      ),
    ).toHaveCount(0);
    await expect(
      tab.getByRole("button", { name: "Open in this tab" }),
    ).toHaveCount(0);
  }
  await openPage(page, "Swap");
  await expect(page.locator(".swap-page-ticket")).toBeVisible();
  await expect(
    page.getByText(/account open in another tab|you can continue here/i),
  ).toHaveCount(0);
  await openPage(page, "Overview");
  await openHere(page);
  expect(await addressOf(page)).toBe(address);
});
