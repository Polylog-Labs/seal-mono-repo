import { devices, expect, test, type Page } from "./fixtures/test";
import {
  closeButton,
  fundedAccount,
  reviewedActions,
} from "./fixtures/phone-reviews";
import { mockAppleBridge } from "./fixtures/apple-bridge";
import { openPage } from "./fixtures/account-setup";
import { navigateMobile } from "./mobile-navigation";

// Independent accounts have different avatars and addresses. Compare the controls
// and typography users see without comparing any wallet identifiers.
function measure(target: Page, selector: string) {
  return target.locator(selector).evaluateAll((elements) =>
    elements.map((el) => {
      const { fontFamily, fontSize, color, backgroundColor, borderRadius } =
        getComputedStyle(el);
      const { x, y, width, height } = el.getBoundingClientRect();
      // Native tabs float inside a capsule. Compare their labels and selected
      // state here. apple-footer checks the platform-specific shape and inset.
      if (el.matches(".mobile-tabs button"))
        return {
          text: el.textContent?.trim(),
          label: el.getAttribute("aria-label"),
          selected: el.getAttribute("aria-current"),
          color,
          fontFamily,
          fontSize,
        };
      // Compare dock actions against the usable bottom edge. The iOS bar
      // reserves another 8px above the glass for its shadow.
      const bar = document
        .querySelector(".mobile-nav")
        ?.getBoundingClientRect();
      const anchored =
        bar?.height &&
        el.matches(".funds-review .action-feedback .button, .swap-page-review");
      const glass = document.documentElement.dataset.nativeOs === "ios";
      return {
        text: el.textContent?.trim(),
        fontFamily,
        fontSize,
        color,
        backgroundColor,
        borderRadius,
        x,
        y: anchored ? bar.top - (glass ? 8 : 0) - y - height : y,
        width,
        height,
      };
    }),
  );
}

async function wallet(target: Page, desktop: boolean) {
  await target.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await fundedAccount(target);
  const row = target.getByTestId("asset-USDC");
  await expect(row).toBeVisible();
  await expect(target.getByTestId("private-balance")).toHaveText(
    "$25.00000000",
  );
  await target.evaluate(() => document.fonts.ready.then(() => {}));

  // Docs is intentionally a web-only link. The shared buttons must still line up.
  const overview = await measure(
    target,
    desktop
      ? ".mac-sidebar button.nav-item, .sidebar-toggle, [data-testid=private-balance], .overview-assets h2"
      : ".quick-action, .mobile-tabs button, [data-testid=private-balance]",
  );
  if (desktop) expect(overview.length).toBeGreaterThan(10);
  else expect(overview).toHaveLength(10);

  await row.getByRole("button", { name: /^USDC/ }).click();
  const detail = target.locator(".asset-page");
  await expect(detail).toBeVisible();
  const asset = await measure(
    target,
    ".asset-back, .asset-page h2, .asset-page-balance, .asset-page-daily, .asset-page-actions button, .asset-page-positions",
  );
  expect(asset).toHaveLength(9);
  await detail.getByRole("button", { name: "Send", exact: true }).click();
  await expect(target.locator(".transfer-address")).toBeVisible();
  await expect(
    target.getByRole("button", { name: "Transfer asset" }),
  ).toContainText("USDC");
  const send = await measure(
    target,
    ".transfer-mode button, .transfer-address, .transfers-page .button.primary",
  );
  expect(send.length).toBeGreaterThan(2);
  return { overview, asset, send };
}

async function swaps(target: Page, desktop: boolean) {
  await openPage(target, "Swap");
  const ticket = target.locator(".swap-page-ticket");
  await ticket.getByRole("button", { name: "Limit", exact: true }).click();
  await expect(target.locator(".market-panel")).toBeVisible();
  const limit = await measure(
    target,
    ".swap-order-tabs button, .swap-market-toggle, .market-panel-tag, .book-head",
  );
  expect(limit).toHaveLength(6);
  await ticket
    .getByRole("button", { name: "Private quotes", exact: true })
    .click();
  const visibility = ticket.getByRole("button", {
    name: "Maker price · Private settlement",
  });
  const tip = target.getByRole("tooltip");
  if (desktop) await visibility.focus();
  else await visibility.tap();
  await expect(tip).toContainText("The trade skips the public order book.");
  if (desktop) await target.keyboard.press("Escape");
  else await visibility.tap();
  await expect(tip).toBeHidden();
  const makers = ticket.getByRole("region", { name: "Makers" });
  await expect(makers).toBeVisible();
  const quotes = await measure(
    target,
    ".trade-visibility, .dark-pool-makers-head, .swap-page-review",
  );
  expect(quotes).toHaveLength(3);
  await makers.getByRole("button", { name: "Makers" }).click();
  const list = target.getByRole("dialog", { name: "Makers" });
  await expect(list).toBeVisible();
  const selection = await measure(
    target,
    ".rfq-makers .segmented-control button, .rfq-maker-pair",
  );
  expect(selection.length).toBeGreaterThan(3);
  await closeButton(list).click();
  return { limit, quotes, selection };
}

async function phoneFlows(target: Page, sendCount: number) {
  const review = await reviewedActions.transfer.open(target);
  await expect(
    review.getByRole("button", { name: "Confirm transfer" }),
  ).toBeVisible();
  const payment = await measure(
    target,
    ".panel-page-bar h2, .panel-back, .review-payment-address, .funds-review .action-feedback .button",
  );
  expect(payment.length).toBeGreaterThanOrEqual(4);
  // Keep the form in place when Back restores the toolbar. A layout shift
  // here can send the next tap on More to the content underneath the tab.
  const formTop = () =>
    target
      .locator(".app-body")
      .evaluate((body) => body.getBoundingClientRect().top + window.scrollY);
  const top = await formTop();
  await review.getByRole("button", { name: "Back", exact: true }).click();
  await expect(target.getByLabel("Amount", { exact: true })).toHaveValue("5");
  expect(await formTop()).toBe(top);
  await navigateMobile(target, "Proof of funds");
  await expect(target.locator(".aml-generate")).toBeVisible();
  const report = await measure(
    target,
    ".aml-generate button, .aml-generate h2",
  );
  expect(report.length).toBeGreaterThan(0);
  await navigateMobile(target, "Settings");
  await target.getByRole("button", { name: "Try sandbox" }).click();
  await expect(
    target.getByRole("button", { name: "Network: Sandbox" }),
  ).toBeVisible();
  await expect(
    target.getByRole("button", { name: "Refresh balances" }),
  ).toBeEnabled();
  const demo = await measure(
    target,
    ".balance-card .card-top, .quick-action, .mobile-tabs button, .overview-assets h2",
  );
  expect(demo).toHaveLength(11);
  await navigateMobile(target, "Transfers");
  await expect(target.locator(".transfer-address")).toBeVisible();
  const demoSend = await measure(
    target,
    ".transfer-mode button, .transfer-address, .submission-options label, .transfers-page .button.primary",
  );
  expect(demoSend.length).toBeGreaterThanOrEqual(sendCount + 2);

  return { payment, report, demo, demoSend };
}

test(
  "the wallet and the site share navigation, asset, send and swap layouts",
  { tag: "@app" },
  async ({ browser, page }, info) => {
    await mockAppleBridge(page);
    const desktop = info.project.name === "macOS";
    const baseURL = info.config.projects.find(
      (project) => project.name === "Safari",
    )!.use.baseURL;
    const web = await browser.newContext({
      ...devices[desktop ? "Desktop Safari" : "iPhone 15"],
      viewport: page.viewportSize()!,
      baseURL,
    });
    try {
      const layout = async (target: Page) => {
        const common = await wallet(target, desktop);
        const trading = await swaps(target, desktop);
        const phone = desktop
          ? undefined
          : await phoneFlows(target, common.send.length);
        return { common, trading, phone };
      };
      const app = await layout(page);
      expect(await layout(await web.newPage())).toEqual(app);
    } finally {
      await web.close();
    }
  },
);
