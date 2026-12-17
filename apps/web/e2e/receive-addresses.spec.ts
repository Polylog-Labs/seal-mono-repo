import { expect, test, type Page } from "./fixtures/test";
import jsQR from "jsqr";
import mock from "../test-support/fork-deployment.ts";
import { parsePaymentAddress } from "../src/files";
import { FrameReader, frameAddress } from "../src/address-qr";
import { fundedSealPool } from "./fixtures/funded-pool";
import { installPool, rpcUrl } from "./fixtures/seal-pool";
import {
  createAccount,
  lockAccount,
  unlockAccount,
  privateAddress,
  restoreAccount,
  shot,
} from "./fixtures/account-setup";

const fields = parsePaymentAddress;

/**
 * The address in the QR codes on screen, as SEAL's scanner collects them: the codes take turns,
 * and stepping through them by hand shows each one, in whole device pixels and readable.
 */
async function shownAddress(page: Page) {
  const steps = page.locator(".address-qr-steps");
  await expect(steps).toContainText("Code 1 of 5");
  // They play by themselves until paused.
  await expect(steps).not.toContainText("Code 1 of 5");
  await page.getByRole("button", { name: "Pause the codes" }).click();
  await expect(
    page.getByRole("button", { name: "Play the codes" }),
  ).toBeVisible();
  const reader = new FrameReader();
  for (let code = 1; code <= 5; code++) {
    await page.getByRole("button", { name: "Next code" }).click();
    const read = reader.read(Uint8Array.from((await shownQr(page))!));
    if ("payload" in read) return frameAddress(read.payload);
    expect(read).toEqual({ read: code, count: 5 });
  }
  throw new Error("The five codes did not make an address");
}

/** The QR code on screen, as a camera would see it: whole device pixels, and readable. */
async function shownQr(page: Page) {
  const image = page.getByAltText("Scan to send to your SEAL address");
  await expect(image).toBeVisible();
  const { css, natural, ratio, clipped } = await image.evaluate(
    (element: HTMLImageElement) => {
      const box = element.getBoundingClientRect();
      // The nearest ancestor that cuts off what does not fit.
      let panel = element.parentElement!;
      while (getComputedStyle(panel).overflowX === "visible")
        panel = panel.parentElement!;
      const edges = panel.getBoundingClientRect();
      return {
        css: box.width,
        natural: element.naturalWidth,
        ratio: window.devicePixelRatio,
        clipped: box.left < edges.left || box.right > edges.right,
      };
    },
  );
  expect(clipped).toBe(false);
  expect(css * ratio).toBeCloseTo(natural, 1);
  // At 320 px the panel has room for 266: the next whole number of pixels per module does not fit.
  expect(css).toBeGreaterThanOrEqual(
    page.viewportSize()!.width < 360 ? 266 : 280,
  );
  const screenshot = (await image.screenshot({ scale: "device" })).toString(
    "base64",
  );
  const { data, width, height } = await page.evaluate(async (png) => {
    const picture = new Image();
    picture.src = `data:image/png;base64,${png}`;
    await picture.decode();
    const canvas = document.createElement("canvas");
    canvas.width = picture.naturalWidth;
    canvas.height = picture.naturalHeight;
    const context = canvas.getContext("2d")!;
    context.drawImage(picture, 0, 0);
    const { width, height } = canvas;
    const pixels = context.getImageData(0, 0, width, height).data;
    return { data: [...pixels], width, height };
  }, screenshot);
  return jsQR(new Uint8ClampedArray(data), width, height)?.binaryData;
}

// A phone's screen: at pixel ratio 1 no whole number of pixels reaches 280 in a narrow window.
test.use({
  deviceScaleFactor:
    Number(process.env.SEAL_ACCOUNT_WIDTHS ?? "1440") < 760 ? 2 : 1,
});

async function openAddresses(page: Page) {
  await page
    .getByRole("button", { name: /^(Shielded transfers|Transfers)$/ })
    .first()
    .click();
  await page.getByRole("tab", { name: "Receive", exact: true }).click();
  await page
    .getByRole("button", { name: "My private address", exact: true })
    .click();
  return page.getByRole("dialog", { name: "Your private address" });
}

test("the private address is shareable, usable in Send, and recovered from a backup", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(240_000);
  // Screenshots at other sizes: SEAL_ACCOUNT_WIDTHS=390 SEAL_ACCOUNT_THEMES=dark
  const width = Number(process.env.SEAL_ACCOUNT_WIDTHS ?? "1440");
  const viewport = { width, height: width < 760 ? 844 : 1000 };
  const colorScheme =
    process.env.SEAL_ACCOUNT_THEMES === "dark" ? "dark" : "light";
  await page.setViewportSize(viewport);
  await page.emulateMedia({ colorScheme });
  await installPool(page, mock);
  const { password, file: recovery } = await createAccount(page);
  // Send options are available only when the account holds an asset.
  await lockAccount(page);
  const usdc = mock.walletDeployment.positions.find(
    (position) => position.symbol === "USDC" && position.mode === "idle",
  )!;
  const commitment = await page.evaluate(
    async ({ config, position, password }) => {
      const access = "/src/account-access.ts";
      const accounts = "/src/private-account.ts";
      const funding = "/e2e/fixtures/funded-account.ts";
      const { selectedAccount } = await import(/* @vite-ignore */ access);
      const { unlockPrivateAccount } = await import(
        /* @vite-ignore */ accounts
      );
      const { fundFixtureSession } = await import(/* @vite-ignore */ funding);
      const { session, vaultKey } = await unlockPrivateAccount(
        config,
        selectedAccount(config).address,
        { password },
      );
      try {
        return await fundFixtureSession(config, session, position, "25000000");
      } finally {
        session.releaseLock?.();
        vaultKey.fill(0);
      }
    },
    { config: { ...mock, rpcUrl }, position: usdc.id, password },
  );
  await fundedSealPool(page, mock, BigInt(commitment));
  await page.reload();
  await unlockAccount(page, password);
  const main = await privateAddress(page);
  expect(fields(main).spendKeyHash).toBeGreaterThan(0n);

  const dock = await openAddresses(page);
  // With one address the share chip is enough. A selector would repeat it.
  await expect(dock.locator(".receive-owners")).toHaveCount(0);
  await expect(dock.locator(".receive-share-head")).toContainText(
    "Main address",
  );
  expect(await shownAddress(page)).toBe(main);
  await shot(page, "addresses-1-share");
  await dock.getByRole("button", { name: "Close dialog" }).click();

  // The send card shortens the pasted address and offers a reclaimable transfer.
  await page.getByRole("tab", { name: "Send", exact: true }).click();
  await page.getByLabel("To", { exact: true }).fill(main);
  await expect(page.locator(".transfer-recipient-chosen")).toContainText(
    /SEAL [\da-f]{4}…[\da-f]{4}/,
  );
  await expect(
    page.getByRole("button", { name: /^Review transfer/ }),
  ).toBeVisible();
  await shot(page, "addresses-2-transfer");
  await page.getByRole("button", { name: "Change recipient" }).click();
  await page.getByLabel("To", { exact: true }).fill("seal_nope");
  await expect(page.getByRole("alert")).toContainText("It starts with SEAL_");
  // A payment link skips the recipient and needs an amount.
  await page.getByRole("button", { name: "As a link", exact: true }).click();
  await expect(page.getByLabel("To", { exact: true })).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: /^Review payment link/ }),
  ).toBeDisabled();
  await shot(page, "addresses-2-link");

  // Save the account file now, then restore it with the recovery words on a fresh device.
  // Settings, opened in the app: a new navigation would ask for the password again.
  await page
    .getByRole("button", { name: "Settings", exact: true })
    .first()
    .click();
  const section = page.getByRole("region", { name: "Account and backup" });
  const downloaded = page.waitForEvent("download");
  await section.getByRole("button", { name: "Download", exact: true }).click();
  const file = (await (await downloaded).path())!;
  // A second context cannot reuse the sender's unlocked session or IndexedDB.
  // Keep the first context open so both downloads remain available.
  const fresh = await browser.newContext({ baseURL, viewport, colorScheme });
  try {
    const restored = await fresh.newPage();
    await installPool(restored, mock);
    await restoreAccount(restored, recovery, password, { accountFile: file });
    expect(await privateAddress(restored)).toBe(main);
    const again = await openAddresses(restored);
    await expect(
      again.getByRole("textbox", { name: "Your private address", exact: true }),
    ).toHaveValue(main);
    expect(await shownAddress(restored)).toBe(main);
  } finally {
    await fresh.close();
  }
});

test("a payment link opens a claim panel that waits for an account", async ({
  page,
}) => {
  await installPool(page, mock);
  const { paymentLinkUrl } = await import("../src/seal-payments");
  const { examplePaymentFile } = await import(
    "../test-support/payment-recipient"
  );
  const urlText = paymentLinkUrl(
    examplePaymentFile(mock.chainId, mock.pool, mock.sealPool!.positions[0].id),
    Date.now() + 86_400_000,
    page.url(),
  );
  const url = urlText;
  await page.goto(url);
  const panel = page.getByRole("dialog", { name: "Claim a payment" });
  await expect(panel).toBeVisible();
  // The code never stays in the address bar.
  expect(new URL(page.url()).hash).toBe("");
  await expect(
    panel.getByRole("button", { name: "Create an account to claim" }),
  ).toBeVisible();
  await expect(panel).toContainText("Payment link");
  await shot(page, "addresses-3-claim");
  await panel.getByRole("button", { name: "Close dialog" }).click();
  await expect(panel).toHaveCount(0);
});

test("the one SEAL address takes direct payments: no separate request to hand out", async ({
  page,
}) => {
  await installPool(page, mock);
  await createAccount(page);
  const main = await privateAddress(page);
  // The address carries its owner's key: a direct payer draws a fresh precommitment from it.
  const parsed = parsePaymentAddress(main);
  expect(parsed.spendKeyHash).not.toBe(0n);
  const addresses = await openAddresses(page);
  await expect(
    addresses.getByRole("button", { name: "Direct request", exact: true }),
  ).toHaveCount(0);
});

test("a hash-based account offers its one payment address and no second one", async ({
  page,
}) => {
  await installPool(page, mock);
  await createAccount(page);
  const main = await privateAddress(page);
  const dialog = await openAddresses(page);
  await expect(
    dialog.getByRole("button", { name: "New address for someone" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "New address for someone" }),
  ).toHaveCount(0);
  await expect(dialog).toContainText(
    "Share your address as often as you like: each payment to it is private.",
  );
  await expect(
    dialog.getByRole("textbox", { name: "Your private address" }),
  ).toHaveValue(main);
  await expect(dialog.getByRole("button", { name: /^Remove/ })).toHaveCount(0);
  // One address: nothing to move between addresses.
  await expect(
    dialog.getByRole("checkbox", { name: /Move arrivals to my main balance/ }),
  ).toHaveCount(0);
});
