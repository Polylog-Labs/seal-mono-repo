import { expect, test, type Locator, type Page } from "./fixtures/test";
import mock from "../test-support/fork-deployment.ts";
import { navigateMobile } from "./mobile-navigation";
import { installPool, rpcUrl } from "./fixtures/seal-pool";
import { openSandboxDeposit, unlockAccount } from "./fixtures/account-setup";
import { fundedSealPool } from "./fixtures/funded-pool";
import { serveAaveRates } from "./public-rates-fixture";

/** Widths the bar and pages must fit, including a browser beside a wallet's side panel. */
const WIDTHS = [1600, 1280, 1100, 1021, 1020, 960, 768, 390] as const;
const PAGES = [
  "Overview",
  "Shield",
  "Swap",
  "Shielded transfers",
  "Activity",
  "Pool",
];
const MORE_PAGES = ["Gas", "Proof of funds", "Relayers", "Status"];

async function serveRates(page: Page) {
  await page.route("**/api/market?kind=rates*", async (route) => {
    const fetchedAt = await page.evaluate(() => Date.now());
    await route.fulfill({
      json: {
        rates: ["USDC", "USDT", "WETH", "WBTC", "wstETH"].map((symbol) => ({
          symbol,
          apr: 0.045,
          fetchedAt,
        })),
      },
    });
  });
}

/** Nothing scrolls sideways, and no card's content spills out of it. */
async function expectNoOverflow(page: Page, where: string) {
  // A resize reflows the page over a frame or two: measure once it has settled. A real overflow
  // still fails, after the wait.
  await expect
    .poll(() => measureOverflow(page), { timeout: 3000 })
    .toEqual({ page: 0, spills: [] })
    .catch(() => {});
  const overflow = await measureOverflow(page);
  expect(overflow.page, `${where}: page scrolls sideways`).toBeLessThanOrEqual(
    0,
  );
  expect(overflow.spills, `${where}: content spills out of`).toEqual([]);
}

async function measureOverflow(page: Page) {
  return page.evaluate(() => {
    const spills = [
      ...document.querySelectorAll<HTMLElement>(
        "main .panel, main .balance-card, main .peace-card, main .swap-page-ticket, .side-dock .modal",
      ),
    ]
      .filter((card) => card.offsetParent !== null)
      // Cards that clip on purpose (artwork bleeding off an edge) are fine.
      .filter((card) => getComputedStyle(card).overflowX === "visible")
      .filter((card) => card.scrollWidth > card.clientWidth + 1)
      .map((card) => card.className);
    return {
      page: Math.max(
        0,
        document.documentElement.scrollWidth - window.innerWidth,
      ),
      spills,
    };
  });
}

/** Go to a page through the bar, its menu or the phone's bottom bar, and wait for it. */
async function open(page: Page, name: string, width: number) {
  if (width <= 760) await navigateMobile(page, name);
  else {
    const link = page
      .getByRole("navigation", { name: "Main navigation" })
      .getByRole("button", { name, exact: true });
    if (await link.isVisible()) await link.click();
    else {
      await page
        .getByRole("banner")
        .getByRole("button", { name: "More", exact: true })
        .click();
      await page
        .getByRole("navigation", { name: "More pages" })
        .getByRole("button", { name: new RegExp(`^${name}`) })
        .click();
    }
  }
  await expect(
    page.getByRole("banner").getByRole("heading", { level: 1 }),
  ).toHaveText(name);
  // The title changes at once; the page itself follows.
  await expect(page.locator("main")).toHaveAttribute("aria-busy", "false");
}

for (const width of WIDTHS) {
  test(`navigation fits ${width}px and keeps every page reachable`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await serveRates(page);
    await page.goto("/sandbox");
    const banner = page.getByRole("banner");
    const title = banner.getByRole("heading", { level: 1 });
    await expect(title).toHaveText("Overview");
    await page.evaluate(() => document.fonts.ready);
    const bar = await page.evaluate(() => {
      const header = document.querySelector<HTMLElement>("header.topnav")!;
      const tabs = document.querySelector<HTMLElement>(
        ".mac-sidebar, .topnav-tabs",
      )!;
      const actions = header
        .querySelector(".topbar-actions")!
        .getBoundingClientRect();
      const linksRight = Math.max(
        0,
        ...[...header.querySelectorAll(".topnav-links > *")]
          .map((element) => element.getBoundingClientRect())
          .filter((rect) => rect.width > 0)
          .map((rect) => rect.right),
      );
      return {
        clipped: tabs.scrollWidth - tabs.clientWidth,
        linksRight,
        actionsLeft: actions.left,
        actionsRight: actions.right,
      };
    });
    // No link is cut off, and links never run under the buttons beside them.
    expect(bar.clipped).toBeLessThanOrEqual(0);
    expect(bar.linksRight).toBeLessThanOrEqual(bar.actionsLeft);
    expect(bar.actionsRight).toBeLessThanOrEqual(width);
    const shown = await page
      .getByRole("navigation", { name: "Main navigation" })
      .locator("button.nav-item")
      .evaluateAll((buttons) =>
        buttons
          .filter((button) => (button as HTMLElement).offsetParent !== null)
          .map((button) => button.getAttribute("aria-label")!),
      );
    if (width <= 760) {
      expect(shown).toEqual([]);
      await expect(
        banner.getByRole("button", { name: "Network: Sandbox" }),
      ).toBeInViewport({ ratio: 1 });
      const gear = banner.getByRole("button", {
        name: "Settings",
        exact: true,
      });
      await gear.focus();
      await page.keyboard.press("Enter");
      await expect(title).toHaveText("Settings");
      await expect(
        page.getByRole("combobox", { name: "Language" }),
      ).toBeVisible();
      await banner.getByRole("button", { name: "Back", exact: true }).click();
      await expect(title).toHaveText("Overview");
      return;
    }
    const more = banner.getByRole("button", {
      name: "More",
      exact: true,
    });
    if (width >= 1021) {
      expect([...shown].sort()).toEqual(
        [...PAGES, ...MORE_PAGES, "Settings"].sort(),
      );
      await expect(more).toHaveCount(0);
      const nav = page.getByRole("navigation", { name: "Main navigation" });
      await nav.getByRole("button", { name: "Collapse sidebar" }).click();
      await expect(nav.locator("button.nav-item:visible")).toHaveCount(
        shown.length,
      );
      const settings = nav.getByRole("button", { name: "Settings" });
      await settings.focus();
      await page.keyboard.press("Enter");
      await expect(title).toHaveText("Settings");
      await expect(settings).toHaveAttribute("aria-current", "page");
      return;
    }
    // The sandbox keeps the same tools in More even when every main tab fits.
    expect(shown).toEqual(PAGES.filter((name) => shown.includes(name)));
    await expect(more).toBeVisible();
    const panel = page.locator(`#${await more.getAttribute("aria-controls")}`);
    // A dropdown on the bar, not a dialog: it opens on hover…
    await more.hover();
    await expect(panel).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.mouse.move(width / 2, 700);
    await expect(panel).toBeHidden();
    // …and from the keyboard, focusing its first item; Escape returns.
    await more.focus();
    await page.keyboard.press("Enter");
    await expect(panel).toBeVisible();
    await expect(panel.getByRole("button").first()).toBeFocused();
    const folded = await panel
      .getByRole("navigation", { name: "More pages" })
      .getByRole("button")
      .evaluateAll((buttons) =>
        buttons.map((button) =>
          button.getAttribute("aria-label")!.replace(/, \d+ incoming$/, ""),
        ),
      );
    // Every page is either in the bar or in the menu, once.
    expect([...shown, ...folded].sort()).toEqual(
      [...PAGES, ...MORE_PAGES].sort(),
    );
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await expect(more).toBeFocused();
    if (!folded.length) return;
    // A folded page opens from the menu, which then marks it selected.
    const target = folded[folded.length - 1];
    await more.click();
    await panel.getByRole("button", { name: new RegExp(`^${target}`) }).click();
    await expect(panel).toBeHidden();
    await expect(title).toHaveText(target);
    await expect(more).toHaveAccessibleDescription(`${target} selected`);
  });

  test(`Overview, Swap, Transfers and the deposit panel fit ${width}px`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await serveRates(page);
    await page.goto("/sandbox");
    const title = page.getByRole("banner").getByRole("heading", { level: 1 });
    await expect(title).toHaveText("Overview");
    await expect(page.getByTestId("asset-USDC")).toBeVisible();
    await expectNoOverflow(page, "Overview");
    // The deposit panel docks beside the page, which narrows it.
    await openSandboxDeposit(page);
    await expect(
      page.getByRole("dialog", { name: "Shield", exact: true }),
    ).toBeVisible();
    await expectNoOverflow(page, "Overview with the deposit panel");
    await page.screenshot({ path: info.outputPath(`deposit-${width}.png`) });
    await page
      .getByRole("dialog", { name: "Shield", exact: true })
      .getByRole("button", {
        name: width <= 760 ? "Back" : "Close dialog",
        exact: true,
      })
      .click();
    for (const name of ["Swap", "Shielded transfers"]) {
      await open(page, name, width);
      await expect(title).toHaveText(name);
      await expectNoOverflow(page, name);
    }
  });
}

test("the account app's Overview and Swap fit every width", async ({
  page,
}) => {
  await page.route("https://**/*", (route) => route.abort());
  await serveAaveRates(page);
  await fundedAccount(page);
  const title = page.getByRole("banner").getByRole("heading", { level: 1 });
  await expect(title).toHaveText("Overview");
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await open(page, "Overview", width);
    await expect(title).toHaveText("Overview");
    await expectNoOverflow(page, `Overview at ${width}px`);
    await open(page, "Swap", width);
    await expect(title).toHaveText("Swap");
    await expectNoOverflow(page, `Swap at ${width}px`);
  }
});

test("an order larger than its note is one action: one fee, one progress, a quiet note of two proofs", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1100, height: 1400 });
  await page.goto("/e2e/fixtures/order-split.html");
  const ticket = page.getByRole("region", { name: "Ticket" });
  await expect(
    ticket.getByRole("button", { name: "Review limit order" }),
  ).toBeVisible();
  // Nothing to tick, and nothing about notes beyond the tooltip.
  await expect(ticket.getByRole("checkbox")).toHaveCount(0);
  await expect(ticket).not.toContainText(/split|lock|note/i);
  // The review: no step rows, one fee line, and "2 private proofs" with why in a tooltip.
  const review = page.getByRole("region", { name: "Order review" });
  await expect(review.getByRole("list", { name: "Steps" })).toHaveCount(0);
  const term = (label: string) =>
    review.locator(".swap-detail").filter({ hasText: label });
  // The split's relay fee is the order's one fee, charged in the sold token; nothing comes off
  // what it receives.
  await expect(review).not.toContainText(/Relayer fee|Solver gas|None/);
  await expect(term("Fee")).toHaveCount(1);
  await expect(term("Fee")).toContainText("0.05 USDC · on top of your sale");
  await expect(term("You receive exactly")).toContainText("100.1 USDT");
  await expect(term("Preparation fee")).toHaveCount(0);
  await expect(term("Network & relay fee")).toHaveCount(0);
  await expect(term("Network gas")).toContainText(
    "Paid by the relayer and the solver",
  );
  const proofs = review.getByRole("button", {
    name: "This needs 2 private proofs",
  });
  await proofs.click();
  await expect(page.getByRole("tooltip")).toHaveText(
    /^The order spends whole notes/,
  );
  await page.keyboard.press("Escape");
  await expect(page.getByRole("tooltip")).toBeHidden();
  // Both proofs as one progress: half done while the balance is prepared, then past it.
  const progress = page.getByRole("region", { name: "Order progress" });
  await expect(progress).toContainText("Private proof 1 of 2 ready");
  await expect(progress).toContainText("Getting your balance ready");
  await expect(progress).toContainText("proof 2 of 2");
  await expect(progress.getByRole("progressbar").first()).toHaveAttribute(
    "aria-valuenow",
    "50",
  );
  await expect(progress).not.toContainText(/Preparing your balance, done/);
});

test("an order that splits offers one proof instead: a nearby amount, or holding the note whole", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1100, height: 1400 });
  await page.goto("/e2e/fixtures/order-split.html");
  const ticket = page.getByRole("region", { name: "Ticket" });
  // Under the amount: the two proofs, quietly, and the nearest amount that needs one.
  await expect(ticket).toContainText("2 private proofs");
  const use = ticket.getByRole("button", { name: "Use 99.62 for 1" });
  await expect(use).toBeVisible();
  // The review's choice: split first by default, or hold the 2,400 note whole for one proof.
  const review = page.getByRole("region", { name: "Order review" });
  const ways = review.getByRole("group", { name: "How to place it" });
  const split = ways.getByRole("radio", { name: /^Split first \(2 proofs\)/ });
  const hold = ways.getByRole("radio", {
    name: /^Hold the whole 2,400 USDC until it closes \(1 proof\)/,
  });
  await expect(split).toBeChecked();
  await expect(ways).toContainText(
    "2,300 comes back when it fills, expires or is cancelled.",
  );
  await hold.check();
  await expect(page.locator("body")).toHaveAttribute("data-way", "hold");
  const term = (label: string) =>
    review.locator(".swap-detail").filter({ hasText: label });
  await expect(term("Held until it closes")).toContainText(
    "2,400 USDC · 2,300 USDC returns after",
  );
  await expect(term("Network gas")).toHaveText("Network gasPaid by the solver");
  await expect(term("Still spendable")).toContainText("99.63 USDC");
  // Held whole, no relayer is paid.
  await expect(term("Fee")).toHaveCount(0);
  await expect(review).not.toContainText(/Relayer fee|Solver gas|None/);
  await expect(review).not.toContainText("This needs 2 private proofs");
  await split.check();
  await expect(term("Fee")).toContainText("0.05 USDC");
  await expect(term("Still spendable")).toContainText("2,399.58 USDC");
  await expect(term("Held until it closes")).toContainText("100 USDC");
  // The suggested amount fills the field, and then one proof is all it needs.
  await use.click();
  await expect(
    ticket.getByRole("textbox", { name: "Swap amount" }),
  ).toHaveValue("99.62");
  await expect(ticket).not.toContainText("2 private proofs");
});

test("an order that can't prepare its balance says plainly what it holds", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1100, height: 1400 });
  await page.goto("/e2e/fixtures/order-split.html?hold=no-payer");
  const review = page.getByRole("region", { name: "Order review" });
  await expect(review.getByRole("list", { name: "Steps" })).toHaveCount(0);
  await expect(review).toContainText(
    "This limit order holds 2,400 USDC of your balance until it fills, expires or is cancelled, and 2,300 USDC of it comes back then. To hold only 100 USDC, connect a wallet to pay a small network fee first.",
  );
  await expect(
    review.locator(".swap-detail").filter({ hasText: "Held until it closes" }),
  ).toContainText("2,400 USDC · 2,300 USDC returns after");
  await expect(
    page.getByRole("region", { name: "Ticket" }).getByRole("checkbox"),
  ).toHaveCount(0);
});

/** The Swap page fixture: `?mode=` opens a tab, `?state=` the Private quotes tab's state. */
const swapFixture = (query = "") => `/e2e/fixtures/swap-route.html${query}`;
/** Panels fade in: capture them settled. */
const shot = (page: Page, path: string) =>
  page.screenshot({ path, animations: "disabled" });
const dark = async (page: Page) => {
  await page.evaluate(() => localStorage.setItem("seal:appearance", "blue"));
  await page.reload();
};

test.describe("order privacy on a phone", () => {
  test.use({ hasTouch: true, viewport: { width: 320, height: 568 } });
  test("each order type has a tap target, a readable disclosure and tap dismissal", async ({
    page,
  }) => {
    await page.goto(swapFixture("?mode=market"));
    const tabs = page.getByRole("group", { name: "Order type" });
    const button = page.locator(".trade-visibility button");
    const tooltip = page.getByRole("tooltip");
    for (const [tab, label, detail] of [
      [
        "Swap",
        "Market price · Public liquidity",
        "without revealing who placed it",
      ],
      ["Limit", "Your price · Public liquidity", "at your price or better"],
      [
        "Private quotes",
        "Maker price · Private settlement",
        "Assets and amounts stay hidden onchain",
      ],
    ]) {
      await tabs.getByRole("button", { name: tab, exact: true }).tap();
      await expect(button).toHaveAccessibleName(label);
      await expect(button).toHaveAccessibleDescription(new RegExp(detail));
      expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await expect(tooltip).toBeHidden();
      await button.tap();
      await expect(tooltip).toContainText(detail);
      await expect(tooltip).toBeInViewport({ ratio: 1 });
      await expect(button).toHaveAttribute("aria-expanded", "true");
      await button.tap();
      await expect(tooltip).toBeHidden();
      await button.tap();
      await expect(tooltip).toBeVisible();
      await tabs.getByRole("button", { name: tab, exact: true }).tap();
      await expect(tooltip).toBeHidden();
    }
  });
});

test("the order privacy label and open tooltip stay centered when the sidebar appears", async ({
  page,
}) => {
  await serveRates(page);
  await page.setViewportSize({ width: 980, height: 900 });
  await page.goto("/sandbox#swap");
  const card = page.locator(".swap-page-ticket");
  const trigger = card.locator(".trade-visibility button");
  const tooltip = page.getByRole("tooltip");
  const center = (item: Locator) =>
    item.evaluate((el) => {
      const { left, width } = el.getBoundingClientRect();
      return left + width / 2;
    });
  await trigger.focus();
  await expect(tooltip).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(page.locator(".mac-sidebar")).toBeVisible();
  for (const item of [trigger, tooltip]) {
    await expect
      .poll(async () => Math.abs((await center(item)) - (await center(card))))
      .toBeLessThan(1);
  }
});

test("the Swap page has three tabs, and Swap is a market order with no route", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.goto(swapFixture("?mode=market"));
  const ticket = page.getByRole("region", { name: "Swap assets" });
  const tabs = ticket.getByRole("group", { name: "Order type" });
  const visibility = ticket.locator(".trade-visibility");
  await expect(visibility).toContainText("Market price · Public liquidity");
  const tooltip = page.getByRole("tooltip");
  await expect(tooltip).toBeHidden();
  const explanation = visibility.getByRole("button");
  await explanation.hover();
  await expect(tooltip).toContainText(
    "Your order fills without revealing who placed it.",
  );
  const detail = (await tooltip.boundingBox())!;
  await page.mouse.move(detail.x + 24, detail.y + 16, { steps: 24 });
  await expect(tooltip).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(tooltip).toBeHidden();
  await page.mouse.move(0, 0);
  await explanation.focus();
  await expect(tooltip).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(tooltip).toBeHidden();
  await explanation.hover();
  await expect(tooltip).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(tooltip).toBeHidden();
  await expect(tabs.getByRole("button")).toHaveText(
    ["Swap", "Limit", "Private quotes"],
    { useInnerText: true },
  );
  await expect(tabs.getByRole("button", { name: "Swap" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  // A market order: no maker, no route; the settings hold slippage only.
  await expect(ticket).not.toContainText(/maker/i);
  await ticket.getByRole("button", { name: "Swap settings" }).click();
  const settings = page.getByRole("dialog", { name: "Swap settings" });
  await expect(settings).toContainText("Maximum slippage");
  await expect(settings).not.toContainText("Route");
  await expect(settings).not.toContainText(/maker/i);
  await settings.getByRole("button", { name: "Close swap settings" }).click();
  await expect(
    ticket.getByRole("button", { name: "Review swap" }),
  ).toBeVisible();
  // The estimate comes from the network; the picture waits for it a little.
  await ticket
    .getByText(/You receive at least|Quote unavailable|No solver can fill/)
    .waitFor({ timeout: 15000 })
    .catch(() => {});
  await shot(page, info.outputPath("tab-swap-light.png"));
  await tabs.getByRole("button", { name: "Limit" }).click();
  await expect(visibility).toContainText("Your price · Public liquidity");
  await visibility.getByRole("button").focus();
  await expect(tooltip).toContainText(
    "The order book and onchain fill show the pair, amounts and price.",
  );
  await page.keyboard.press("Escape");
  await expect(tooltip).toBeHidden();
  await expect(
    ticket.getByRole("button", { name: "Review limit order" }),
  ).toBeVisible();
  const book = ticket.getByRole("complementary", { name: "Order book" });
  const toggle = ticket.getByRole("button", { name: "Order book and orders" });
  await expect(book).toContainText("No open limit orders for this pair yet.");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(toggle).toHaveAttribute(
    "aria-controls",
    (await book.getAttribute("id"))!,
  );
  await shot(page, info.outputPath("tab-limit-light.png"));
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(book).toHaveCount(0);
  await tabs.getByRole("button", { name: "Private quotes" }).click();
  await expect(toggle).toHaveCount(0);
  await tabs.getByRole("button", { name: "Limit" }).click();
  await expect(book).toHaveCount(0);
  await toggle.click();
  await expect(book).toBeVisible();

  await dark(page);
  await expect(tabs.getByRole("button", { name: "Swap" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await shot(page, info.outputPath("tab-swap-dark.png"));
  await tabs.getByRole("button", { name: "Limit" }).click();
  await shot(page, info.outputPath("tab-limit-dark.png"));

  // Three tabs fit a phone's ticket.
  await page.setViewportSize({ width: 390, height: 900 });
  await expectNoOverflow(page, "Swap tabs at 390px");
  await expect(book).toBeVisible();
  const bookBox = (await book.boundingBox())!;
  const ticketBox = (await ticket.locator(".swap-page-ticket").boundingBox())!;
  expect(bookBox.y).toBeGreaterThanOrEqual(ticketBox.y + ticketBox.height);
  const row = (await tabs.boundingBox())!;
  const card = (await ticket.locator(".swap-page-ticket").boundingBox())!;
  expect(row.x + row.width).toBeLessThanOrEqual(card.x + card.width);
});

test("Private quotes lists makers' quotes and reviews the picked one with its exact terms", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.goto(swapFixture());
  const ticket = page.getByRole("region", { name: "Swap assets" });
  await expect(
    ticket.getByRole("button", { name: "Private quotes" }),
  ).toHaveAttribute("aria-pressed", "true");
  await ticket
    .getByRole("button", { name: "Maker price · Private settlement" })
    .click();
  await expect(page.getByRole("tooltip")).toContainText(
    "Makers see the pair and rounded amount. The trade skips the public order book. Assets and amounts stay hidden onchain.",
  );
  await page.keyboard.press("Escape");
  // Each verified quote: what you receive, the maker, a countdown and the fee.
  const quotes = ticket.getByRole("group", { name: "2 quotes Ask again" });
  const rows = quotes.getByRole("listitem");
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText("0.025 WETH");
  await expect(rows.first()).toContainText("Best");
  await expect(rows.first()).toContainText("0xc6f4…0c51 · Fee 0.42 USDC");
  await expect(rows.first().getByLabel("Quote valid for")).toHaveText(
    /^1:[34]\d$/,
  );
  await expect(rows.nth(1)).toContainText("0.0248 WETH");
  // The best is preselected, and the buy field shows it exactly.
  const best = ticket.getByRole("radio", {
    name: "0.025 WETH from 0xc6f4…0c51",
  });
  await expect(best).toBeChecked();
  await expect(ticket.getByLabel("Estimated swap output")).toHaveText("0.025");
  await expect(ticket).toContainText("Exact, after fees · maker quote");
  await expect(ticket).not.toContainText("You receive at least");
  // Max slippage, and the price it is measured against, said plainly.
  const slippage = ticket.locator(".dark-pool-slippage");
  await expect(slippage).toContainText("Max slippage0.5%");
  await expect(slippage).toContainText(
    "Measured against the market quote on Swap: 0.0249 WETH.",
  );
  // It is set where the Swap tab sets it.
  await ticket.getByRole("button", { name: "Swap settings" }).click();
  await expect(
    page.getByRole("dialog", { name: "Swap settings" }),
  ).toContainText("Maximum slippage");
  await page
    .getByRole("dialog", { name: "Swap settings" })
    .getByRole("button", { name: "Close swap settings" })
    .click();
  // Each listed maker's bounds, from its listing.
  const makers = ticket.getByRole("region", { name: "Makers" });
  await expect(makers).toContainText("2 makers listed");
  await expect(makers).toContainText("0xc6f4…0c51From 1 USDC");
  await expect(makers).toContainText("0x0b0B…0b0B1 – 150 USDC");
  await shot(page, info.outputPath("private-quotes-quotes-light.png"));

  // Review replaces the ticket with the maker's exact terms.
  await ticket.getByRole("button", { name: "Review trade" }).click();
  const review = page.getByRole("dialog", { name: "Review trade" });
  await expect(review).toContainText("You receive exactly");
  await expect(review).toContainText("0xc6f4…0c51");
  await expect(review).toContainText("Quote valid for");
  await expect(review).not.toContainText(/Relayer fee|Solver gas|None/);
  await expect(
    review.locator(".swap-detail").filter({ hasText: "Fee" }),
  ).toContainText("0.42 USDC");
  await expect(review).toContainText("nothing is traded");
  await expect(review).not.toContainText("Auction");
  await expect(ticket.locator(".swap-page-ticket")).toBeHidden();
  await expect(
    ticket.getByRole("button", { name: "Accept quote" }),
  ).toBeEnabled();
  await shot(page, info.outputPath("private-quotes-review-light.png"));

  // Go back to choose a different quote. The old terms cannot be confirmed.
  await review.getByRole("button", { name: "Close dialog" }).click();
  await ticket
    .getByRole("radio", { name: "0.0248 WETH from 0x0b0B…0b0B" })
    .check();
  await expect(review).toHaveCount(0);
  await expect(ticket.getByLabel("Estimated swap output")).toHaveText("0.0248");
  await expect(
    ticket.getByRole("button", { name: "Review trade" }),
  ).toBeVisible();

  // The maker list stays one click away, in the dock.
  await makers.getByRole("button", { name: "Makers" }).click();
  const list = page.getByRole("dialog", { name: "Makers" });
  await expect(list.getByRole("listitem")).toHaveCount(2);
  const pairs = list.getByRole("listitem").first().locator(".rfq-maker-pair");
  await expect(pairs.nth(0).locator("span")).toHaveText([
    "USDC → WETH",
    "From 1 USDC",
  ]);
  await expect(pairs.nth(1).locator("span")).toHaveText([
    "WETH → USDC",
    "Up to 2.5 WETH",
  ]);
  await expect(list).toContainText("1 refusal");
  await list.getByRole("button", { name: "One maker" }).click();
  await expect(list.getByRole("radio")).toHaveCount(2);
  await shot(page, info.outputPath("private-quotes-makers-light.png"));

  await dark(page);
  await expect(rows.first()).toContainText("0.025 WETH");
  await shot(page, info.outputPath("private-quotes-quotes-dark.png"));
  await ticket.getByRole("button", { name: "Review trade" }).click();
  await expect(review).toBeVisible();
  await shot(page, info.outputPath("private-quotes-review-dark.png"));

  await page.setViewportSize({ width: 390, height: 1100 });
  await expectNoOverflow(page, "Private quotes at 390px");
  await shot(page, info.outputPath("private-quotes-phone-dark.png"));
});

test("Private quotes asks nobody until Get best quote, then asks for the rounded size", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.goto(swapFixture("?state=idle&amount=1234.56"));
  const ticket = page.getByRole("region", { name: "Swap assets" });
  const status = ticket.locator(".dark-pool-status");
  // Before the request: the size makers will be asked for, rounded down, and who.
  await expect(status).toContainText("1,200 USDC");
  await status.getByRole("button", { name: "Quote request" }).click();
  await expect(page.getByRole("tooltip")).toHaveText(
    "Get best quote asks up to 3 makers, picked at random, for 1,200 USDC, and takes the best quote within your max slippage. Sizes are rounded down to two significant figures, so your exact amount isn’t shared. Nothing is sent before you ask.",
  );
  await ticket
    .getByRole("button", { name: "Max slippage", exact: true })
    .click();
  await expect(page.getByRole("tooltip")).toContainText(
    "Measured against the market quote on Swap for the same size, or the best maker quote if the market has none.",
  );
  await expect(ticket.getByRole("group", { name: /quotes/ })).toHaveCount(0);
  await shot(page, info.outputPath("private-quotes-get-light.png"));
  const amount = ticket.getByRole("textbox", { name: "Swap amount" });
  // Typing alone sends nothing.
  await amount.fill("1234.5");
  await expect(status).toContainText("1,200 USDC");
  await expect(
    page.evaluate(() => (window as unknown as { rfqAsks: string[] }).rfqAsks),
  ).resolves.toEqual([]);
  await ticket.getByRole("button", { name: "Get best quote" }).click();
  // The ticket now shows the size that was asked, and the request is out.
  await expect(amount).toHaveValue("1200");
  await expect(status).toHaveText("Asking makers for quotes…");
  await expect(
    ticket.getByRole("button", { name: "Getting best quote…" }),
  ).toBeDisabled();
  // A size already in its bucket is asked as it is.
  await page.goto(swapFixture("?state=idle&amount=100"));
  await expect(status).toContainText("100 USDC");
  await status.getByRole("button", { name: "Quote request" }).click();
  await expect(page.getByRole("tooltip")).toHaveText(
    "Get best quote asks up to 3 makers, picked at random, for 100 USDC, and takes the best quote within your max slippage. Nothing is sent before you ask.",
  );
  await expect(
    ticket.getByRole("button", { name: "Get best quote" }),
  ).toBeEnabled();
});

/** The asks the fixture's makers received: "fresh" for a press, "renew" for a renewal. */
const rfqAsks = (page: Page) =>
  page.evaluate(() => (window as unknown as { rfqAsks: string[] }).rfqAsks);

test("Get best quote takes the best quote within max slippage and opens its review at once", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.goto(swapFixture("?state=idle&answer=quoted"));
  const ticket = page.getByRole("region", { name: "Swap assets" });
  await ticket.getByRole("button", { name: "Get best quote" }).click();
  // No pick, no second click: the best quote within 0.5% of the market is under review.
  const review = page.getByRole("dialog", { name: "Review trade" });
  await expect(review).toContainText("0.025 WETH");
  await expect(review).toContainText("0xc6f4…0c51");
  await expect(ticket.locator(".swap-page-ticket")).toBeHidden();
  await expect(ticket.locator(".dark-pool-quotes li.is-picked")).toContainText(
    "0.025 WETH",
  );
  await expect(
    ticket.getByRole("button", { name: "Accept quote" }),
  ).toBeEnabled();
  expect(await rfqAsks(page)).toEqual(["fresh"]);
  await shot(page, info.outputPath("private-quotes-auto-review-light.png"));
});

test("with no quote within max slippage, it says how far the best is and offers Swap", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.goto(swapFixture("?state=idle&answer=outside"));
  const ticket = page.getByRole("region", { name: "Swap assets" });
  await ticket.getByRole("button", { name: "Get best quote" }).click();
  const notice = ticket.locator(".dark-pool-outside");
  await expect(notice).toHaveAttribute("role", "alert");
  await expect(notice).toHaveText(
    /^No quote is within your 0\.5% max slippage\. The best pays 0\.025 WETH, 1\.97% below the market quote on Swap: 1\.47% past your limit\. Allow more slippage, or use Swap\./,
  );
  // Nothing is reviewed, and nothing outside the limit can be picked.
  await expect(page.getByRole("dialog", { name: "Review trade" })).toHaveCount(
    0,
  );
  await expect(
    ticket.getByRole("radio", { name: "0.025 WETH from 0xc6f4…0c51" }),
  ).toBeDisabled();
  await expect(
    ticket.getByRole("button", { name: "Get best quote" }),
  ).toBeEnabled();
  await shot(page, info.outputPath("private-quotes-outside-light.png"));
  // Allowing more slippage makes the best quote one click away.
  await notice.getByRole("button", { name: "Change slippage" }).click();
  const settings = page.getByRole("dialog", { name: "Swap settings" });
  await settings
    .getByRole("textbox", { name: "Custom maximum slippage (%)" })
    .fill("3");
  await settings.getByRole("button", { name: "Close swap settings" }).click();
  await expect(notice).toHaveCount(0);
  await ticket.getByRole("button", { name: "Review trade" }).click();
  await expect(
    page.getByRole("dialog", { name: "Review trade" }),
  ).toContainText("0.025 WETH");
  // Or Swap, with the same amount.
  await page.goto(swapFixture("?state=outside"));
  await ticket
    .locator(".dark-pool-outside")
    .getByRole("button", { name: "Use Swap" })
    .click();
  await expect(
    ticket.getByRole("button", { name: "Swap", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(
    ticket.getByRole("textbox", { name: "Swap amount" }),
  ).toHaveValue("100");
});

test("a quote that runs out under review is asked for again, of the same makers, without a click", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  // The first quotes are usable for four seconds; the renewal's for 1:45.
  await page.goto(swapFixture("?state=idle&answer=expiring"));
  const ticket = page.getByRole("region", { name: "Swap assets" });
  await ticket.getByRole("button", { name: "Get best quote" }).click();
  const review = page.getByRole("dialog", { name: "Review trade" });
  await expect(review).toContainText("0.025 WETH");
  // It runs out: the same makers are asked again, and the new best opens for review.
  await expect(review).toContainText("0.0251 WETH", { timeout: 15_000 });
  expect(await rfqAsks(page)).toEqual(["fresh", "renew"]);
  await expect(
    ticket.getByRole("button", { name: "Accept quote" }),
  ).toBeEnabled();
});

test("renewals stop after two, and the button asks again", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  // Every round runs out four seconds after it arrives.
  await page.goto(swapFixture("?state=idle&answer=expiring&again=expiring"));
  const ticket = page.getByRole("region", { name: "Swap assets" });
  await ticket.getByRole("button", { name: "Get best quote" }).click();
  await expect
    .poll(() => rfqAsks(page), { timeout: 30_000 })
    .toEqual(["fresh", "renew", "renew"]);
  // The last one runs out too: no third renewal; the main button asks for new quotes.
  await expect(
    ticket.getByRole("button", { name: "Get best quote" }),
  ).toBeEnabled({ timeout: 15_000 });
  await page.waitForTimeout(2_000);
  expect(await rfqAsks(page)).toEqual(["fresh", "renew", "renew"]);
  await ticket.getByRole("button", { name: "Get best quote" }).click();
  await expect
    .poll(() => rfqAsks(page))
    .toEqual(["fresh", "renew", "renew", "fresh"]);
});

test("More than the balance asks no maker or relayer, and says so on the button", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  // The fixture holds 5,000 USDC.
  await page.goto(swapFixture("?state=idle&amount=6000"));
  const ticket = page.getByRole("region", { name: "Swap assets" });
  const button = ticket.getByRole("button", {
    name: "Insufficient USDC balance",
  });
  await expect(button).toBeDisabled();
  await expect(
    ticket.getByRole("button", { name: "Get best quote" }),
  ).toHaveCount(0);
  // Back within the balance, makers can be asked again.
  await ticket.getByRole("textbox", { name: "Swap amount" }).fill("4000");
  await expect(
    ticket.getByRole("button", { name: "Get best quote" }),
  ).toBeEnabled();
});

test("Private quotes says plainly when no maker can fill, and Swap keeps the amount", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  const ticket = page.getByRole("region", { name: "Swap assets" });
  const notice = ticket.locator(".dark-pool-notice");
  await page.goto(swapFixture("?state=large"));
  await expect(notice).toHaveAttribute("role", "alert");
  await expect(notice).toContainText(
    "Insufficient maker liquidity for this size. Try a smaller amount, or use Swap.",
  );
  // Asking again can't lift a maker's maximum.
  await expect(notice.getByRole("button", { name: "Ask again" })).toHaveCount(
    0,
  );
  // Without a quote the main button asks makers, and asking again can't help here.
  await expect(
    ticket.getByRole("button", { name: "Get best quote" }),
  ).toBeDisabled();
  await expect(ticket.getByRole("region", { name: "Makers" })).toContainText(
    "1 – 150 USDC",
  );
  await shot(page, info.outputPath("private-quotes-no-fill-light.png"));
  await notice.getByRole("button", { name: "Use Swap" }).click();
  await expect(
    ticket.getByRole("button", { name: "Swap", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(
    ticket.getByRole("textbox", { name: "Swap amount" }),
  ).toHaveValue("2000");

  // No maker answered in time: the same message, and asking again may help.
  await page.goto(swapFixture("?state=timeout"));
  await expect(notice).toContainText(
    "Insufficient maker liquidity for this size.",
  );
  await expect(notice.getByRole("button", { name: "Ask again" })).toBeVisible();
  await page.goto(swapFixture("?state=asking"));
  await expect(ticket.locator(".dark-pool-status")).toHaveText(
    "Asking makers for quotes…",
  );
  await page.goto(swapFixture("?state=account"));
  await expect(ticket.locator(".dark-pool-status")).toHaveText(
    "Open your account to ask makers for quotes.",
  );

  await page.goto(swapFixture("?state=large"));
  await dark(page);
  await expect(notice).toBeVisible();
  await shot(page, info.outputPath("private-quotes-no-fill-dark.png"));
});

test("with no maker listed the Private quotes tab stays and says who can run one", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.goto(swapFixture("?state=empty"));
  const ticket = page.getByRole("region", { name: "Swap assets" });
  const empty = ticket.locator(".dark-pool-empty");
  await expect(empty).toHaveText(
    "No makers are quoting right now. Anyone can run a maker →",
  );
  await expect(
    empty.getByRole("link", { name: "Anyone can run a maker →" }),
  ).toHaveAttribute("href", "https://docs.sealpool.app/maker/");
  await expect(ticket.getByRole("region", { name: "Makers" })).toHaveCount(0);
  await expect(
    ticket.getByRole("button", { name: "Get best quote" }),
  ).toBeDisabled();
  await shot(page, info.outputPath("private-quotes-empty-light.png"));
  await dark(page);
  await expect(empty).toBeVisible();
  await shot(page, info.outputPath("private-quotes-empty-dark.png"));
});

test("a failed proof leaves the notes free and Swap one click away", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.goto(swapFixture("?state=failed"));
  const ticket = page.getByRole("region", { name: "Swap assets" });
  const status = page.getByRole("dialog", { name: "Request status" });
  await expect(status.getByRole("alert")).toContainText(
    "The maker didn’t settle, so nothing was traded. The quote expired.",
  );
  await expect(status).toContainText("Your notes are free again.");
  await expect(ticket.locator(".dark-pool-notice")).toContainText(
    "The maker didn’t settle, so nothing was traded. Ask again, or use Swap.",
  );
  await shot(page, info.outputPath("private-quotes-failed-light.png"));
  await status.getByRole("button", { name: "Use Swap" }).click();
  await expect(status).toHaveCount(0);
  await expect(
    ticket.getByRole("button", { name: "Swap", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(
    ticket.getByRole("textbox", { name: "Swap amount" }),
  ).toHaveValue("100");
});

test("return to the ticket to edit without confirming old terms", async ({
  page,
}) => {
  await page.goto(swapFixture());
  const ticket = page.getByRole("region", { name: "Swap assets" });
  await ticket.getByRole("button", { name: "Review trade" }).click();
  await expect(
    ticket.getByRole("button", { name: "Accept quote" }),
  ).toBeVisible();
  await expect(ticket.locator(".swap-page-ticket")).toBeHidden();
  await page
    .getByRole("dialog", { name: "Review trade" })
    .getByRole("button", { name: "Close dialog" })
    .click();
  await ticket.getByRole("textbox").first().fill("250");
  await expect(
    ticket.getByRole("button", { name: "Accept quote" }),
  ).toHaveCount(0);
  await expect(
    ticket.getByRole("button", { name: "Review trade" }),
  ).toBeVisible();
});

/** `FIXTURE_PASSWORD` of fixtures/account-access.ts, which runs in the page. */
const FIXTURE_PASSWORD = "fixture passphrase with seven plain words";

/** An unlocked account holding 25 USDC. */
async function fundedAccount(page: Page) {
  const usdc = mock.walletDeployment.positions.find(
    (p) => p.symbol === "USDC" && p.mode === "idle",
  )!;
  await page.route("**/api/market?kind=prices", (route) =>
    route.fulfill({
      json: { quotes: { USDC: { usd: 1, updatedAt: Date.now() } } },
    }),
  );
  await page.route("https://data-api.binance.vision/**", (route) =>
    route.abort(),
  );
  await installPool(page, mock);
  const commitment = await page.evaluate(
    async ({ config, position }) => {
      const path = "/e2e/fixtures/funded-account.ts";
      const { fundedAccountFixture } = await import(/* @vite-ignore */ path);
      return fundedAccountFixture(config, position, "25000000");
    },
    { config: { ...mock, rpcUrl }, position: usdc.id },
  );
  await fundedSealPool(page, mock, BigInt(commitment));
  await page.reload();
  await unlockAccount(page, FIXTURE_PASSWORD);
  await expect(
    page.getByRole("button", { name: "Refresh balances", exact: true }),
  ).toBeVisible();
}

/**
 * The ticket's action as a thumb finds it: inside the screen, above the bottom navigation (or
 * the keyboard, `keyboard` px tall), and the element under its centre is the button itself.
 */
async function reachable(page: Page, keyboard = 0) {
  const action = page.locator(".swap-page-ticket .swap-page-review");
  await expect(action).toBeVisible();
  const measure = () =>
    action.evaluate((button, covered) => {
      const box = button.getBoundingClientRect();
      const hit = document.elementFromPoint(
        box.left + box.width / 2,
        box.top + box.height / 2,
      );
      const nav = document.querySelector(".mobile-nav");
      const navTop =
        nav && getComputedStyle(nav).display !== "none"
          ? nav.getBoundingClientRect().top
          : innerHeight;
      return {
        top: box.top,
        bottom: box.bottom,
        floor: Math.min(navTop, innerHeight - covered),
        onTop: button.contains(hit),
      };
    }, keyboard);
  // The bottom bar slides in and out: measured once it has finished moving.
  await expect
    .poll(async () => {
      const where = await measure();
      return where.onTop && where.bottom <= where.floor;
    })
    .toBe(true);
  const where = await measure();
  expect(where.top, "the action starts on screen").toBeGreaterThanOrEqual(0);
  expect(
    where.bottom,
    "the action ends above the navigation and the keyboard",
  ).toBeLessThanOrEqual(where.floor);
  expect(where.onTop, "nothing covers the action").toBe(true);
}

for (const viewport of [
  { width: 375, height: 667 },
  { width: 390, height: 844 },
  { width: 360, height: 640 },
]) {
  test(`on a ${viewport.width}x${viewport.height} phone the swap, limit and private-quote actions stay above the bottom navigation`, async ({
    page,
  }, info) => {
    await fundedAccount(page);
    await page.setViewportSize(viewport);
    await navigateMobile(page, "Swap");
    const ticket = page.locator(".swap-page-ticket");
    const amount = ticket.getByLabel("Swap amount", { exact: true });
    // The market tab first: this deployment quotes no market, and the note saying so makes it taller.
    await amount.fill("10");
    await reachable(page);
    await ticket
      .getByRole("button", { name: "Private quotes", exact: true })
      .click();
    await reachable(page);
    await ticket.getByRole("button", { name: "Limit", exact: true }).click();
    await page.getByLabel("Buy amount (minimum receive)").fill("9.9");
    await reachable(page);
    await page.screenshot({
      path: info.outputPath(`limit-${viewport.width}.png`),
    });
    // The open book and order history now follow the ticket. The action
    // sticks to the ticket's end, then scrolls away with it.
    await ticket.evaluate((el) =>
      el.scrollIntoView({ block: "end", behavior: "instant" }),
    );
    await reachable(page);
    const book = page.getByRole("complementary", { name: "Order book" });
    await expect(book).toContainText("No open limit orders for this pair yet.");
    await page.evaluate(() =>
      scrollTo(0, document.documentElement.scrollHeight),
    );
    await expect(book).toBeInViewport();
    await expect(ticket.locator(".swap-page-review")).not.toBeInViewport();
    await page
      .getByRole("region", { name: "Your limit orders" })
      .getByRole("tab", { name: "Order history" })
      .click({ trial: true });
    await page.evaluate(() => scrollTo(0, 0));
    // A thumb on it opens the review.
    await ticket.getByRole("button", { name: "Review limit order" }).click();
    await expect(
      page.getByRole("heading", { name: "Review limit order" }),
    ).toBeVisible();
  });
}

test("with a phone's keyboard open, the ticket's action sits above the keyboard and the bottom bar steps aside", async ({
  page,
}) => {
  await fundedAccount(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await navigateMobile(page, "Swap");
  const ticket = page.locator(".swap-page-ticket");
  await ticket.getByRole("button", { name: "Limit", exact: true }).click();
  const amount = ticket.getByLabel("Swap amount", { exact: true });
  await amount.fill("10");
  await amount.focus();
  // Safari and Chrome shrink only the visual viewport for a keyboard: as a 336 px one does.
  const keyboard = 336;
  const visible = (height: number) =>
    page.evaluate((shown) => {
      const visual = window.visualViewport!;
      Object.defineProperty(visual, "height", {
        configurable: true,
        get: () => shown,
      });
      visual.dispatchEvent(new Event("resize"));
    }, height);
  await visible(844 - keyboard);
  await expect(page.locator("html")).toHaveAttribute("data-keyboard", "open");
  await expect(
    page.getByRole("navigation", { name: "Mobile navigation" }),
  ).toBeHidden();
  await reachable(page, keyboard);
  // The keyboard closes: the bar returns, and the action sits above it again.
  await visible(844);
  await expect(page.locator("html")).not.toHaveAttribute("data-keyboard");
  await expect(
    page.getByRole("navigation", { name: "Mobile navigation" }),
  ).toBeVisible();
  await reachable(page);
  // A browser that shrinks the whole page for the keyboard instead: still in reach.
  await page.evaluate(() => {
    delete (window.visualViewport as unknown as { height?: number }).height;
  });
  await page.setViewportSize({ width: 390, height: 844 - keyboard });
  await amount.focus();
  await reachable(page);
});
