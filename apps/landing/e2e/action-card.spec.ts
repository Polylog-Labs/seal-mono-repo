import { expect, test, type Page, type BrowserContext } from "@playwright/test";
import config from "../../web/test-support/sepolia-config.json" with { type: "json" };
import previewConfig from "../../web/public/preview-config.json" with { type: "json" };
import { accountWallet } from "../../web/e2e/fixtures/account-wallet";
import {
  serveOfflineRelayer,
  serveSepoliaRpc,
} from "../../web/e2e/fixtures/sepolia-network";
import { serveAaveRates } from "../../web/e2e/public-rates-fixture";
import { serveSwapQuotes } from "../../web/e2e/swap-quote-fixture";
import { xwingPublicKey } from "@seal-pool/sdk";
import { paymentAddress } from "../../web/src/files";
import mock from "../../web/test-support/fork-deployment.ts";
import {
  accountCatalog,
  emptySealPool,
  rpcUrl,
} from "../../web/e2e/fixtures/seal-pool";
import {
  accountDock,
  createAccount,
} from "../../web/e2e/fixtures/account-setup";
const recipient = paymentAddress({
  spendKeyHash: 123n,
  viewingPublicKey: xwingPublicKey(new Uint8Array(32).fill(7), "viewing"),
});
async function setup(page: Page, context: BrowserContext, preview = false) {
  const wallet = await accountWallet(context);
  await serveSepoliaRpc(context);
  await serveOfflineRelayer(context);
  await serveAaveRates(context);
  await serveSwapQuotes(context);
  await context.route("https://data-api.binance.vision/**", (r) =>
    r.fulfill({
      json: [
        {
          symbol: "ETHUSDT",
          lastPrice: "2500",
          closeTime: Date.now(),
          count: 1,
        },
        {
          symbol: "WBTCUSDT",
          lastPrice: "80000",
          closeTime: Date.now(),
          count: 1,
        },
        { symbol: "USDCUSDT", lastPrice: "1", closeTime: Date.now(), count: 1 },
        { symbol: "XAUTUSDT", lastPrice: "0", closeTime: Date.now(), count: 0 },
      ],
    }),
  );
  await context.route("**/test-support/sepolia-config.json", (r) =>
    r.fulfill({
      json: preview ? previewConfig : config,
    }),
  );
  await page.goto("/");
  return wallet;
}
for (const [width, preview] of [
  [390, false],
  [1440, false],
  [390, true],
  [1440, true],
] as const) {
  for (const action of ["Shield", "Unshield", "Send", "Swap"] as const)
    test(`${action} complete draft reaches ${preview ? "sandbox" : "app"} at ${width}px`, async ({
      page,
      context,
    }) => {
      // Both flows boot the wallet in a new tab. The real app also sets up an account.
      test.setTimeout(preview ? 60_000 : 120_000);
      await page.setViewportSize({ width, height: 1000 });
      await setup(page, context, preview);
      if (!preview) {
        // An empty pool behind the app's RPC: the account opens and syncs offline.
        await context.route(accountCatalog, (route) =>
          route.fulfill({ json: { ...mock, rpcUrl } }),
        );
        await emptySealPool(context, mock);
      }
      const card = page.getByRole("region", {
        name: "Private account actions",
      });
      await card.getByRole("tab", { name: action, exact: true }).click();
      if (action === "Send" || action === "Shield" || action === "Unshield") {
        await card
          .getByRole("textbox", { name: "Amount", exact: true })
          .fill("25.123456");
        if (action === "Send")
          await card
            .getByRole("textbox", { name: "Recipient’s SEAL address" })
            .fill(recipient);
        if (action === "Unshield")
          await expect(card.getByRole("textbox")).toHaveCount(1);
      } else {
        await expect(
          card.getByRole("button", { name: "You pay asset" }),
        ).toHaveText("USDC");
        await expect(
          card.getByRole("button", { name: "You receive asset" }),
        ).toHaveText("USDT");
        await card
          .getByRole("textbox", { name: "You pay", exact: true })
          .fill("500");
        await expect(
          card.getByLabel("You receive", { exact: true }),
        ).toHaveText("≈ 500");
        await card.getByRole("button", { name: "You receive asset" }).click();
        await page.getByRole("option", { name: /WBTC/ }).click();
        await expect(
          card.getByLabel("You receive", { exact: true }),
        ).toHaveText("≈ 0.00625");
      }
      await card.getByRole("tab", { name: "Shield", exact: true }).click();
      await card.getByRole("tab", { name: action, exact: true }).click();
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      await card.screenshot({
        path: `/tmp/seal-full-${action}-${width}.png`,
      });
      const opened = context.waitForEvent("page");
      await card.getByRole("button", { name: action, exact: true }).click();
      const app = await opened;
      await expect(app).toHaveURL(
        preview ? /5196\/sandbox\?network=ethereum/ : /5196\/(#.*)?$/,
      );
      await expect(page).toHaveURL("http://127.0.0.1:5195/");
      expect(await app.evaluate(() => window.opener)).toBeNull();
      if (preview) {
        // Check the destination before checking the draft in its dialog or swap ticket.
        await expect(
          app
            .locator(".sandbox-shell")
            .getByRole("button", { name: "Network: Sandbox", exact: true }),
        ).toBeVisible({ timeout: 30_000 });
      } else {
        // The real app opens on its own network and reads the draft once.
        await expect(
          app.getByRole("button", { name: "Network: Sepolia", exact: true }),
        ).toBeVisible({ timeout: 30_000 });
        await expect(app).toHaveURL("http://127.0.0.1:5196/");
        // A new visitor sets up an account first; then the filled form opens.
        await expect(
          accountDock(app).getByRole("button", {
            name: /Create a new account/,
          }),
        ).toBeVisible();
        await createAccount(app, { opened: true });
      }
      if (action === "Swap") {
        // A swap draft opens the swap page's ticket.
        const ticket = app.getByRole("region", { name: "Swap assets" });
        await expect(
          app.getByRole("dialog", { name: "Review swap" }),
        ).toHaveCount(0);
        await expect(
          ticket.getByRole("button", { name: "Swap from", exact: true }),
        ).toContainText("USDC");
        await expect(
          ticket.getByRole("button", { name: "Swap to", exact: true }),
        ).toContainText("WBTC");
        await expect(
          ticket.getByRole("textbox", { name: "Swap amount", exact: true }),
        ).toHaveValue("500");
      } else if (preview) {
        const dialog = app.getByRole("dialog");
        await expect(dialog).toBeVisible();
        await expect(dialog.locator("#demo-amount")).toHaveValue("25.123456");
      } else {
        const dialog = app.getByRole("dialog", {
          name: action === "Send" ? "Send privately" : action,
          exact: true,
        });
        await expect(
          dialog.getByLabel(
            action === "Shield"
              ? "Amount to shield"
              : action === "Send"
                ? "Amount to send"
                : "Amount to receive",
          ),
        ).toHaveValue("25.123456");
        await expect(
          dialog.getByRole("button", { name: "Select asset" }),
        ).toHaveText("USDC");
        if (action === "Send")
          await expect(dialog.getByLabel("Recipient SEAL address")).toHaveValue(
            recipient,
          );
        // Only what the draft holds: a withdrawal has no default destination.
        if (action === "Unshield")
          await expect(dialog).toContainText("Choose a wallet");
      }
      if (!preview) {
        expect(new URL(app.url()).hash).toBe("");
        return;
      }
      expect(new URL(app.url()).hash).toBe(action === "Swap" ? "#swap" : "");
    });
}
test("ordinary visits and invalid order links keep the real-account overview", async ({
  page,
  context,
}) => {
  // This case visits six links, each of which starts the wallet.
  test.setTimeout(120_000);
  await setup(page, context, true);
  // Older links name /app; they open the same app at the root.
  for (const hash of [
    "",
    "#action=action=swap&asset=USDC&amount=NaN&destination=WBTC",
    // A margin order draft from earlier releases is no account action.
    "#margin?asset=WETH&side=long&leverage=2&amount=1&quoteAsset=USDC",
  ])
    for (const path of ["/", "/app"]) {
      await page.goto("http://127.0.0.1:5196" + path + hash);
      await expect(page.locator(".topbar h1")).toHaveText("Overview", {
        timeout: 30_000,
      });
      await expect(page).toHaveURL("http://127.0.0.1:5196/" + hash);
      await expect(page.locator(".demo-banner")).toHaveCount(0);
    }
});
test("card height is smooth; hero content and viewport cue stay steady", async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await setup(page, context);
  const before = await page.locator("#hero-title").boundingBox(),
    canvas = await page.locator(".hero-flow").boundingBox();
  const heights = await page.evaluate(async () => {
    const panel = document.querySelector<HTMLElement>(".action-card-height")!;
    const start = panel.getBoundingClientRect().height;
    (
      document.querySelector('[role="tab"][id$="-send"]') as HTMLElement
    ).click();
    const samples: number[] = [];
    const cue = document.querySelector(".scroll-cue")!;
    const nextSection = document.querySelector("#why-seal")!;
    const cueY = cue.getBoundingClientRect().y;
    const sectionY = nextSection.getBoundingClientRect().y;
    const layoutShifts: number[] = [];
    const until = performance.now() + 450;
    while (performance.now() < until) {
      await new Promise(requestAnimationFrame);
      samples.push(panel.getBoundingClientRect().height);
      layoutShifts.push(
        Math.abs(cue.getBoundingClientRect().y - cueY),
        Math.abs(nextSection.getBoundingClientRect().y - sectionY),
      );
    }
    return { start, samples, layoutShifts };
  });
  const end = heights.samples.at(-1)!;
  expect(end).toBeGreaterThan(heights.start + 30);
  expect(
    heights.samples.some((h) => h > heights.start + 2 && h < end - 2),
  ).toBe(true);
  expect(Math.max(...heights.layoutShifts)).toBeLessThan(1);
  expect((await page.locator("#hero-title").boundingBox())!.y).toBe(before!.y);
  expect((await page.locator(".hero-flow").boundingBox())!.height).toBe(
    canvas!.height,
  );
  await page.screenshot({
    path: "/tmp/seal-landing-desktop-polish.png",
    fullPage: true,
  });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(page.locator(".action-card-height")).toHaveCSS(
    "transition-duration",
    "0s",
  );
  await page.getByRole("button", { name: "Switch to dark mode" }).click();
  await page.screenshot({ path: "/tmp/seal-landing-hero-dark.png" });
  for (const [width, height] of [
    [1660, 989],
    [1440, 900],
    [1366, 768],
    [1280, 720],
    [1024, 768],
  ]) {
    await page.setViewportSize({ width, height });
    await expect
      .poll(async () => {
        const card = (await page
          .locator(".landing-action-card")
          .boundingBox())!;
        return card.y + card.height;
      })
      .toBeLessThanOrEqual(height - 8);
    expect(await page.evaluate(() => scrollY)).toBe(0);
    const cue = (await page.locator(".scroll-cue").boundingBox())!;
    expect(Math.abs(cue.y + cue.height - (height - 38))).toBeLessThan(1);
    const nextSection = (await page.locator("#why-seal").boundingBox())!;
    for (const action of ["Shield", "Send", "Swap", "Unshield"]) {
      await page.getByRole("tab", { name: action, exact: true }).click();
      expect(await page.locator(".scroll-cue").boundingBox()).toEqual(cue);
      expect((await page.locator("#why-seal").boundingBox())!.y).toBe(
        nextSection.y,
      );
    }
    await page.screenshot({
      path: `/tmp/seal-action-card-compact-${width}.png`,
    });
  }
  await page.setViewportSize({ width: 390, height: 1000 });
  await page.screenshot({
    path: "/tmp/seal-landing-mobile-polish.png",
    fullPage: true,
  });
});

test("invalid amounts stay editable and unavailable prices never show a fabricated quote", async ({
  page,
  context,
}) => {
  await setup(page, context);
  const card = page.getByRole("region", { name: "Private account actions" });
  await card
    .getByRole("textbox", { name: "Amount", exact: true })
    .fill("0.1234567");
  await card.getByRole("button", { name: "Shield", exact: true }).click();
  await expect(card.getByRole("alert")).toContainText("6 decimal places");
  await card.getByRole("tab", { name: "Swap", exact: true }).click();
  await card.getByRole("textbox", { name: "You pay", exact: true }).fill("10");
  await card.getByRole("button", { name: "You receive asset" }).click();
  await page.getByRole("option", { name: /DAI/ }).click();
  await expect(card.getByLabel("You receive", { exact: true })).toHaveText("—");
  await expect(
    card.getByRole("status").filter({ hasText: "Estimate unavailable" }),
  ).toBeVisible();
});

test("asset picker opens at its final position from the first frame", async ({
  page,
  context,
}) => {
  // Exercise three layouts with 6× CPU throttling, including search and dismissal.
  test.setTimeout(90_000);
  await setup(page, context);
  await page.evaluate(() => document.fonts.ready);
  await page.getByRole("tab", { name: "Swap", exact: true }).click();
  const trigger = page.getByRole("button", {
    name: "You receive asset",
    exact: true,
  });
  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 6 });
  try {
    // Reopening after a resize must not briefly show the old coordinates either.
    for (const [width, height] of [
      [1440, 900],
      [1280, 720],
      [390, 844],
    ]) {
      await page.setViewportSize({ width, height });
      await trigger.hover();
      const frames = await trigger.evaluate(async (button) => {
        const samples: {
          x: number;
          y: number;
          width: number;
          height: number;
        }[] = [];
        if (!(button instanceof HTMLButtonElement))
          throw new Error("Expected an asset picker button");
        button.click();
        const until = performance.now() + 250;
        // At 6× CPU throttling the first paint can take the entire window.
        // Keep that first rectangle and always compare it with a later frame.
        do {
          await new Promise(requestAnimationFrame);
          // The phone dialog is fixed to the bottom while its contents slide in.
          const menu = document.querySelector(
            ".mobile-token-sheet[open], .searchable-token-menu",
          );
          if (!menu) {
            if (samples.length) throw new Error("Asset picker disappeared");
            continue;
          }
          const { x, y, width, height } = menu.getBoundingClientRect();
          samples.push({ x, y, width, height });
        } while (performance.now() < until || samples.length === 1);
        return samples;
      });
      expect(frames.length).toBeGreaterThan(1);
      for (const frame of frames) {
        expect(frame).toEqual(frames.at(-1));
        expect(frame.width).toBeGreaterThan(0);
        expect(frame.height).toBeGreaterThan(0);
        expect(frame.y).toBeGreaterThanOrEqual(12);
        if (width === 390) {
          expect(frame.x).toBe(0);
          expect(frame.width).toBe(width);
          expect(frame.y + frame.height).toBeCloseTo(height, 0);
        } else {
          expect(frame.x).toBeGreaterThanOrEqual(12);
          expect(frame.x + frame.width).toBeLessThanOrEqual(width - 12);
          expect(frame.y + frame.height).toBeLessThanOrEqual(height - 8);
        }
      }
      const search = page.getByRole("textbox", { name: "Search assets" });
      if (width === 390) await expect(search).not.toBeFocused();
      else await expect(search).toBeFocused();
      await search.fill("wrapped bitcoin");
      await expect(page.getByRole("option")).toHaveCount(1);
      await search.press("Escape");
      await expect(trigger).toBeFocused();
      await expect(page.getByRole("listbox")).toHaveCount(0);
    }
  } finally {
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
  }
});
