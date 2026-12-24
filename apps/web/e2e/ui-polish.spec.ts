import { navigateMobile } from "./mobile-navigation";
import {
  openSandboxDeposit,
  saveLockedAccount,
  unlockAccount,
} from "./fixtures/account-setup";
import {
  accountCatalog,
  emptySealPool,
  installPool,
  rpcUrl,
  servePool,
} from "./fixtures/seal-pool";
import { fundedSealPool } from "./fixtures/funded-pool";
import { expect, test, type Page } from "./fixtures/test";
import deployed from "../test-support/fork-deployment.ts";
import mock from "../test-support/fork-deployment.ts";

/** `FIXTURE_PASSWORD` of fixtures/account-access.ts, which runs in the page. */
const FIXTURE_PASSWORD = "fixture passphrase with seven plain words";

/**
 * Opens "/" on the suite's synthetic Sepolia deployment on any dev server: a plain `vite` has no
 * account catalog, and "/" then falls back to the preview, which is the sandbox. Its pool has no
 * code on Sepolia, so an empty pool answers on an intercepted RPC; on a live RPC the account's
 * sync fails, and its error panel takes the dock.
 */
async function serveDeployment(page: Page) {
  const config = {
    ...deployed,
    rpcUrl,
    rpcFallbacks: undefined,
    rpcPolicy: undefined,
  };
  await page.route(accountCatalog, (route) => route.fulfill({ json: config }));
  await emptySealPool(page, deployed);
}

async function serveRates(page: Page, failed = () => false) {
  await page.route("**/api/market?kind=rates*", async (route) => {
    if (failed()) return route.fulfill({ status: 503 });
    const fetchedAt = await page.evaluate(() => Date.now());
    await route.fulfill({
      json: {
        rates: ["USDC", "USDT", "WETH", "WBTC", "wstETH"].map((symbol) => ({
          symbol,
          apr: symbol === "wstETH" ? 0 : 0.045,
          fetchedAt,
        })),
      },
    });
  });
}

test("saved rate status ages, expires offline, and recovers when connectivity returns", async ({
  page,
  context,
}) => {
  await page.clock.install();
  let failed = false;
  await serveRates(page, () => failed);
  await page.goto("/sandbox");
  const status = page.locator(".public-rate-status");
  await expect(status).toContainText("Updated just now");
  failed = true;
  await page.clock.fastForward(130_000);
  await expect(status).toContainText("Showing saved rates");
  await expect(status).toContainText("Updated 2 min ago");
  // The assets table's APY column (asset, balance, APY, yield, actions).
  const apy = page.getByTestId("asset-USDC").getByRole("cell").nth(2);
  await expect(apy).toHaveText("4.60% net APY · saved");
  await context.setOffline(true);
  await expect(page.locator(".connection-notice")).toContainText(
    "You’re offline",
  );
  await expect(status.getByRole("button")).toBeDisabled();
  await page.clock.fastForward(61 * 60_000);
  // The column shows the bare example rate.
  await expect(apy).toHaveText("3.14%");
  await expect(page.getByTestId("asset-USDC")).toContainText("$23,829.12");
  failed = false;
  await context.setOffline(false);
  await expect(page.locator(".connection-notice")).toHaveCount(0);
  await expect(status).toContainText("Updated just now");
  await expect(apy).toHaveText("4.60%");
  await expect(page.getByTestId("asset-USDC")).not.toContainText("saved");
});

test("pane navigation preserves scroll positions and moves keyboard focus to the page title", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await serveRates(page);
  await page.goto("/sandbox");
  await expect(page.getByTestId("private-balance")).toBeVisible();
  await expect(page.locator(".public-rate-status")).toContainText(
    "Updated just now",
  );
  const nav = page.getByRole("navigation", { name: "Mobile navigation" });
  // The phone overview can be shorter than 450px of scrollable content.
  // Restore an interior point, where a jump to the very bottom would also fail.
  const overviewY = await page.evaluate(() =>
    Math.floor((document.documentElement.scrollHeight - innerHeight) / 2),
  );
  expect(overviewY).toBeGreaterThan(0);
  await page.evaluate((y) => window.scrollTo(0, y), overviewY);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(overviewY);
  await navigateMobile(page, "Pool");
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  await expect(
    page.getByRole("heading", { name: "Pool", exact: true }),
  ).toBeFocused();
  await page.evaluate(() => window.scrollTo(0, 250));
  await nav.getByRole("button", { name: "Overview", exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(overviewY);
  await page.goBack();
  await expect(
    page.getByRole("heading", { name: "Pool", exact: true }),
  ).toBeFocused();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(250);
});

for (const width of [320, 390, 760]) {
  test(`mobile navigation keeps every page reachable at ${width}px`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ colorScheme: width === 390 ? "light" : "dark" });
    await serveRates(page);
    await page.goto("/sandbox");
    const nav = page.getByRole("navigation", { name: "Mobile navigation" });
    await expect(page.locator("html")).toHaveAttribute(
      "data-theme",
      width === 390 ? "light" : "blue",
    );
    // Icon tabs, named for assistive technology; Swap and the rest are in More.
    const tabs = nav.getByRole("button");
    await expect(tabs).toHaveCount(4);
    for (const [index, name] of [
      "Overview",
      "Transfers",
      "Activity",
      "More",
    ].entries())
      await expect(tabs.nth(index)).toHaveAttribute("aria-label", name);
    const targets = await nav.getByRole("button").evaluateAll((buttons) =>
      buttons.map((button) => {
        const rect = button.getBoundingClientRect();
        return {
          width: rect.width,
          height: rect.height,
          left: rect.left,
          right: rect.right,
        };
      }),
    );
    for (const target of targets) {
      expect(target.width).toBeGreaterThanOrEqual(44);
      expect(target.height).toBeGreaterThanOrEqual(44);
      expect(target.left).toBeGreaterThanOrEqual(0);
      expect(target.right).toBeLessThanOrEqual(width);
    }
    for (const [name, title] of [
      ["Swap", "Swap"],
      ["Transfers", "Shielded transfers"],
      ["Activity", "Activity"],
      ["Pool", "Pool"],
      ["Settings", "Settings"],
      ["Overview", "Overview"],
    ]) {
      await navigateMobile(page, name);
      await expect(
        page.getByRole("heading", { name: title, exact: true, level: 1 }),
      ).toBeFocused();
      await expect(page.locator(".topbar h1")).toHaveText(title);
      await expect(page.locator("main h1")).toHaveCount(0);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(page.locator(".app-shell")).not.toHaveAttribute("inert", "");
      if (["Swap", "Pool", "Settings"].includes(name)) {
        await expect(
          nav.getByRole("button", { name: "More", exact: true }),
        ).toHaveAccessibleDescription(`${name} selected`);
      } else {
        await expect(
          nav.getByRole("button", { name, exact: true }),
        ).toHaveAttribute("aria-current", "page");
      }
    }
    await page.screenshot({
      path: info.outputPath("mobile-navigation.png"),
      animations: "disabled",
    });
    await navigateMobile(page, "Settings");
    await nav.getByRole("button", { name: "More", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "More", exact: true });
    await expect(
      dialog.getByRole("button", { name: "Settings", exact: true }),
    ).toHaveAttribute("aria-current", "page");
    await page.screenshot({
      path: info.outputPath("mobile-more.png"),
      animations: "disabled",
    });
  });
}

test("mobile More menu supports dismissal, keyboard focus and desktop resizing", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await serveRates(page);
  await page.goto("/sandbox");
  const more = page
    .getByRole("navigation", { name: "Mobile navigation" })
    .getByRole("button", { name: "More", exact: true });
  const dialog = page.getByRole("dialog", { name: "More", exact: true });
  // A docked panel, not a modal: focus starts on it and moves through it in
  // order, without a trap.
  await more.click();
  await expect(dialog).toBeFocused();
  await expect(dialog).toHaveAttribute("aria-modal", "false");
  await page.keyboard.press("Tab");
  await expect(
    dialog.getByRole("button", { name: "Back", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Tab");
  // Pages are listed alphabetically.
  await expect(
    dialog.getByRole("button", { name: "Gas", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(more).toBeFocused();
  await more.click();
  await dialog.getByRole("button", { name: "Back", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(more).toBeFocused();
  await more.click();
  await page.setViewportSize({ width: 1024, height: 844 });
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".app-shell")).not.toHaveAttribute("inert", "");
  // Rotation to a desktop width replaces More with the complete sidebar.
  const sidebar = page.getByRole("navigation", { name: "Main navigation" });
  await expect(sidebar.locator("button.nav-item")).toHaveCount(11);
  await sidebar.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Settings", exact: true, level: 1 }),
  ).toBeFocused();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(more).toHaveAttribute("aria-expanded", "false");
});

test("pool amounts share a starting edge and form a centered desktop column", async ({
  page,
}) => {
  await serveRates(page);
  await servePool(page, mock);
  await page.goto("/?page=status");
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("button", { name: "Pool", exact: true })
    .click();
  const table = page.locator(".account-pool-table");
  await expect(table).toContainText("$");
  await page.evaluate(() => document.fonts.ready);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const { starts, center, midpoint } = await table.evaluate((table) => {
      const bounds = table.getBoundingClientRect();
      const amounts = [...table.querySelectorAll(":scope > div > strong")].map(
        (amount) => {
          const text = document.createRange();
          text.selectNodeContents(amount);
          return text.getBoundingClientRect();
        },
      );
      const starts = amounts.map((amount) => amount.left);
      const end = Math.max(...amounts.map((amount) => amount.right));
      return {
        starts,
        center: (Math.min(...starts) + end) / 2,
        midpoint: bounds.left + bounds.width / 2,
      };
    });
    expect(starts.length).toBeGreaterThan(1);
    expect(Math.max(...starts) - Math.min(...starts)).toBeLessThan(1);
    if (width === 1440) expect(Math.abs(center - midpoint)).toBeLessThan(1);
  }
});

for (const theme of ["light", "blue"]) {
  test(`sandbox help opens from Settings and returns focus in ${theme} theme`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await serveRates(page);
    await page.goto("/sandbox");
    await expect(page.getByTestId("private-balance")).toBeVisible();
    await page.evaluate(
      (theme) => document.documentElement.setAttribute("data-theme", theme),
      theme,
    );
    // The top bar has no help button: the sandbox's guide opens from its Settings.
    const header = page.locator("header");
    await expect(
      header.getByRole("button", { name: "Help", exact: true }),
    ).toHaveCount(0);
    await header.getByRole("button", { name: "Settings", exact: true }).click();
    await expect(page.locator(".nav-menu-panel")).toHaveCount(0);
    const help = page.getByRole("button", { name: "How SEAL works" });
    await help.click();
    const dialog = page.getByRole("dialog", { name: "How SEAL works" });
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute("aria-modal", "false");
    await expect(dialog).toContainText(
      "Move funds from a connected wallet into your private SEAL balance.",
    );
    await expect(dialog).toContainText(
      "Move funds from your private SEAL balance to a public wallet address.",
    );
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(help).toBeFocused();
    await navigateMobile(page, "Overview");
    await expect(
      page
        .getByRole("navigation", { name: "Mobile navigation" })
        .getByRole("button", { name: "Transfers", exact: true }),
    ).toHaveAccessibleDescription("1 incoming transfer");
    await page.screenshot({
      path: info.outputPath("overview-mobile.png"),
      fullPage: true,
    });
    await navigateMobile(page, "Pool");
    await page.screenshot({
      path: info.outputPath("pool-mobile.png"),
      fullPage: true,
    });
    await page.setViewportSize({ width: 1440, height: 1050 });
    await page.screenshot({
      path: info.outputPath("pool-desktop.png"),
      fullPage: true,
    });
  });
}

for (const width of [390, 1440]) {
  test(`transfers keeps send, receive and account tools accessible at ${width}px`, async ({
    page,
    context,
  }, info) => {
    await page.setViewportSize({ width, height: 1000 });
    await serveRates(page);
    await serveDeployment(page);
    await saveLockedAccount(page, deployed);
    await page.goto("/");
    await expect(page.locator(".app-shell")).toBeVisible();
    // An unlock lives only in the page that made it: a new visit asks for the password again.
    await unlockAccount(page, FIXTURE_PASSWORD);
    await page.evaluate(() =>
      document.documentElement.setAttribute("data-theme", "blue"),
    );
    const nav = page.getByRole("navigation", {
      name: width < 760 ? "Mobile navigation" : "Main navigation",
    });
    await nav
      .getByRole("button", {
        name: width < 760 ? "Transfers" : "Shielded transfers",
        exact: true,
      })
      .click();
    const sendTab = page.getByRole("tab", { name: "Send", exact: true });
    const receiveTab = page.getByRole("tab", { name: "Receive", exact: true });
    await expect(
      page.getByRole("heading", { name: "Send privately" }),
    ).toBeInViewport();
    await expect(
      page.locator(".transfers-page .shield-card-heading img"),
    ).toBeVisible();
    if (width === 1440) {
      await expect(
        page.locator(".transfers-page .transfer-art img"),
      ).toBeVisible();
    }
    await expect(
      page.getByRole("button", { name: /^Review transfer/ }),
    ).toBeVisible();
    await expect(
      page.getByRole("region", { name: "Your transfers" }),
    ).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      )
      .toBe(true);
    await page.screenshot({
      path: info.outputPath("transfers.png"),
      fullPage: true,
    });

    await receiveTab.click();
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.getByRole("button", { name: "Copy my address" }).click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toMatch(/^SEAL_[A-Za-z]+$/);
    const open = page.getByRole("button", { name: /^Open a transfer/ });
    await open.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toHaveAccessibleName("Receive a transfer");
    const options = dialog.getByRole("group", { name: "Receive options" });
    await expect(
      options.getByRole("button", { name: "Payment file" }),
    ).toHaveAttribute("aria-pressed", "true");
    await options.getByRole("button", { name: "My address" }).click();
    await expect(
      dialog.getByLabel("Your private address", { exact: true }),
    ).toHaveValue(/^SEAL_[A-Za-z]+$/);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(open).toBeFocused();
    await page
      .getByRole("button", { name: "Request payment", exact: true })
      .click();
    await expect(dialog).toHaveAccessibleName("Request a payment");
    await expect(
      dialog.getByLabel("Amount to request", { exact: true }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await sendTab.click();

    if (width < 760) await navigateMobile(page, "Overview");
    else
      await nav.getByRole("button", { name: "Overview", exact: true }).click();
    await expect(page.locator(".balance-card")).toBeVisible();
    await expect(
      page.getByText("Proof verification", { exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByText("Verifier status unavailable", { exact: true }),
    ).toHaveCount(0);
    await expect(page.locator(".testnet-rate-details")).toHaveCount(0);
  });
}

test("footer reaches the viewport bottom on short pages and follows long content", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1500 });
  await serveRates(page);
  await serveDeployment(page);
  await page.goto("/?page=status");
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("button", { name: "Shielded transfers" })
    .click();
  const footer = page.locator("footer");
  await expect(footer).toBeInViewport();
  await expect
    .poll(async () => {
      const bounds = await footer.boundingBox();
      return Math.abs(bounds!.y + bounds!.height - 1500);
    })
    .toBeLessThan(2);
  // A phone has no footer: its links are in More and the docs, and the page ends with its
  // content, clear of the tab bar.
  await page.setViewportSize({ width: 390, height: 600 });
  await expect(footer).toBeHidden();
  const transfers = page.getByRole("region", { name: "Your transfers" });
  await page.evaluate(() =>
    window.scrollTo(0, document.documentElement.scrollHeight),
  );
  const content = await transfers.boundingBox();
  const nav = await page
    .getByRole("navigation", { name: "Mobile navigation" })
    .boundingBox();
  expect(content!.y + content!.height).toBeLessThanOrEqual(nav!.y);
});

for (const mode of ["idle", "aave"] as const) {
  test(`the overview's last section shows what is idle and what is in Aave (25 USDC ${mode})`, async ({
    page,
  }) => {
    const usdc = mock.walletDeployment.positions.find(
      (p) => p.symbol === "USDC" && p.mode === mode,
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
    // 25 USDC of shares in one saved note, in the chosen position: an idle share is a token
    // unit, an Aave share is worth one at the funded pool's totals.
    const commitment = await page.evaluate(
      async ({ config, position, shares }) => {
        const path = "/e2e/fixtures/funded-account.ts";
        const { fundedAccountFixture } = await import(/* @vite-ignore */ path);
        return fundedAccountFixture(config, position, shares);
      },
      {
        config: { ...mock, rpcUrl },
        position: usdc.id,
        shares: mode === "idle" ? "25000000" : "25000000000000",
      },
    );
    await fundedSealPool(page, mock, BigInt(commitment));
    await page.reload();
    await unlockAccount(page, FIXTURE_PASSWORD);
    await expect(page.getByTestId("private-balance")).toHaveText(/^\$25\.00/);
    const [idle, aave] =
      mode === "idle" ? ["$25.00", "$0.00"] : ["$0.00", "$25.00"];
    // Closed, the section's line already says where the money is: together, the total balance.
    const summary = page.getByTestId("idle-aave-summary");
    await expect(summary).toHaveText(`Idle ${idle} · Aave ${aave}`);
    await page.getByText("Positions and notes", { exact: true }).click();
    const table = page.getByRole("region", { name: "Idle and Aave balances" });
    await expect(table).toBeVisible();
    await expect(table.getByRole("columnheader")).toHaveText([
      "Asset",
      "Idle",
      "In Aave",
    ]);
    const cells = table.getByTestId("idle-aave-USDC").getByRole("cell");
    await expect(cells.nth(mode === "idle" ? 0 : 1)).toHaveText("25$25.00");
    await expect(cells.nth(mode === "idle" ? 1 : 0)).toHaveText("0—");
    await expect(table.getByTestId("idle-aave-total")).toHaveText(
      `Total${idle}${aave}`,
    );
    // A hidden balance stays hidden here too.
    await page.getByRole("button", { name: "Hide balance" }).click();
    await expect(summary).toHaveText("Idle •••• · Aave ••••");
    await expect(table.getByTestId("idle-aave-total")).toHaveText(
      "Total••••••••",
    );
    await expect(table).not.toContainText("25");
  });
}

test("signup centers the account choices and both forms on the wave", async ({
  page,
}) => {
  await installPool(page, mock);
  const card = page.locator(".account-signup");
  const chrome = page.locator(
    ".mobile-tabs, .mac-sidebar, .topnav, main > footer",
  );
  await expect(card.getByRole("heading")).toHaveText(
    "Save, swap, and send privately",
  );
  await expect(page.locator(".signup-wave canvas.balance-flow")).toHaveCount(1);
  await expect(card.getByRole("button")).toHaveText([
    "Create account",
    "Restore account",
    "Try sandbox mode",
  ]);
  await expect(
    card.getByRole("link", { name: "Privacy policy" }),
  ).toHaveAttribute("href", "https://sealpool.app/privacy");
  await expect(
    card.getByRole("link", { name: "Terms of service" }),
  ).toHaveAttribute("href", "https://sealpool.app/tos");
  await page.evaluate(() => document.fonts.ready);
  for (const [width, height] of [
    [320, 568],
    [440, 879],
    [1440, 1000],
  ]) {
    await page.setViewportSize({ width, height });
    await expect(chrome).toHaveCount(0);
    const initial = (await card.boundingBox())!;
    expect(initial.x + initial.width / 2).toBeCloseTo(width / 2, 0);
    expect(initial.y + initial.height / 2).toBeCloseTo(height / 2, 0);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);
    for (const action of ["Create", "Restore"]) {
      const opener = card.getByRole("button", {
        name: action + " account",
        exact: true,
      });
      await opener.click();
      const panel = page.locator(".signup-dock .account-dock");
      await expect(
        panel.getByRole("heading", { name: action + " your account" }),
      ).toBeVisible();
      await expect(card).toBeHidden();
      await expect(chrome).toHaveCount(0);
      const box = (await panel.boundingBox())!;
      expect(box.x + box.width / 2).toBeCloseTo(width / 2, 0);
      if (width < 761)
        await panel.getByRole("button", { name: "Back", exact: true }).click();
      else {
        const angle = () =>
          panel.evaluate((node) =>
            node.style.getPropertyValue("--card-edge-angle"),
          );
        await page.mouse.move(width - 10, height / 2);
        await expect.poll(angle).not.toBe("");
        const first = await angle();
        await page.mouse.move(10, height / 2);
        await expect.poll(angle).not.toBe(first);
        await page.emulateMedia({ reducedMotion: "reduce" });
        await expect.poll(angle).toBe("");
        await page.keyboard.press("Escape");
        await page.emulateMedia({ reducedMotion: "no-preference" });
      }
      await expect(opener).toBeVisible();
    }
  }
  await card.getByRole("button", { name: "Try sandbox mode" }).click();
  await expect(page.locator(".sandbox-shell")).toBeVisible();
  await page.goBack();
  await expect(card).toBeVisible();
});

test("only a completed pull refreshes the phone Overview", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await serveRates(page);
  await page.goto("/sandbox");
  const card = page.locator(".overview-top > .balance-card");
  await expect(card).toBeVisible();
  await expect(card.locator(".balance-sync")).toHaveCount(0);
  // Pull translates the whole page. Measure the card before that transform.
  const height = () =>
    card.evaluate((element) => getComputedStyle(element).height);
  const settled = await height();
  const pull = (end: "touchend" | "touchcancel") =>
    card.evaluate((target, type) => {
      for (const [name, y] of [
        ["touchstart", 100],
        ["touchmove", 360],
        [type, 0],
      ] as const) {
        const event = new Event(name, { bubbles: true, cancelable: true });
        Object.defineProperty(event, "touches", {
          value: y ? [{ clientX: 100, clientY: y }] : [],
        });
        target.dispatchEvent(event);
      }
      return document.documentElement.style.getPropertyValue("--pull-offset");
    }, end);
  expect(await pull("touchcancel")).toBe("0px");
  await expect(page.locator("html[data-pull]")).toHaveCount(0);
  await expect(page.locator(".pull-refresh.is-syncing")).toHaveCount(0);
  await pull("touchend");
  await expect(page.locator(".pull-refresh.is-syncing")).toBeVisible();
  expect(await height()).toBe(settled);
  await expect(page.locator(".boot-screen")).toHaveCount(0);
  await expect(page.locator("html[data-pull]")).toHaveCount(0);
  await expect(card.getByTestId("private-balance")).toBeVisible();
  expect(await height()).toBe(settled);
});

test("each Overview tile opens the matching phone page and tab", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await serveRates(page);
  await page.goto("/sandbox");
  const actions = page.getByRole("navigation", { name: "Account actions" });
  for (const name of ["Shield", "Swap", "Receive", "Unshield", "Send"]) {
    await actions.getByRole("button", { name, exact: true }).click();
    if (name === "Swap")
      await expect(
        page.getByRole("region", { name: "Swap assets" }),
      ).toBeVisible();
    else
      await expect(
        page.getByRole("tab", { name, exact: true }),
      ).toHaveAttribute("aria-selected", "true");
    await navigateMobile(page, "Overview");
  }
  await expect(actions).toBeVisible();
});

test("a tap on the phone's bar closes the open panel, on the same page too", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/sandbox");
  const bar = page.getByRole("navigation", { name: "Mobile navigation" });
  const deposit = page.getByRole("dialog", { name: "Shield", exact: true });
  const more = page.getByRole("dialog", { name: "More", exact: true });
  for (const name of ["Activity", "Overview"]) {
    await openSandboxDeposit(page);
    await expect(deposit).toBeVisible();
    await bar.getByRole("button", { name, exact: true }).click();
    await expect(deposit).toHaveCount(0);
    await expect(
      page.getByRole("banner").getByRole("heading", { level: 1 }),
    ).toHaveText(name);
    await bar.getByRole("button", { name: "More", exact: true }).click();
    await expect(more).toBeVisible();
    await bar.getByRole("button", { name, exact: true }).click();
    await expect(more).toHaveCount(0);
  }
  // More opens over nothing, and closes itself.
  await bar.getByRole("button", { name: "More", exact: true }).click();
  await expect(more).toBeVisible();
  await bar.getByRole("button", { name: "More", exact: true }).click();
  await expect(more).toHaveCount(0);
});

test("the language picker fits the phone and preserves the current page", async ({
  page,
}) => {
  await page.goto("/sandbox");
  for (const width of [320, 390, 430]) {
    await page.setViewportSize({ width, height: 844 });
    await page
      .getByRole("banner")
      .getByRole("button", { name: "Settings", exact: true })
      .click();
    const picker = page.getByRole("combobox", { name: "Language" });
    await expect(picker).toBeInViewport({ ratio: 1 });
    const box = (await picker.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    await picker.selectOption("es");
    await expect(page.locator(".topnav-title")).toHaveText("Ajustes");
    await page.getByRole("combobox", { name: "Idioma" }).selectOption("en");
    await expect(page.locator(".topnav-title")).toHaveText("Settings");
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await expect(page.getByTestId("private-balance")).toBeVisible();
  }
});

test.describe("mobile swap controls", () => {
  test.use({ hasTouch: true, isMobile: true });
  for (const lang of ["ru", "en", "es"]) {
    test(`order types stay together with their full names and no stuck highlight in ${lang}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 393, height: 852 });
      await serveRates(page);
      await page.goto(`/sandbox?network=ethereum&lang=${lang}#swap`);
      const header = page.locator(".swap-ticket-header");
      const tabs = header.locator(".swap-order-tabs button");
      await expect(tabs).toHaveCount(3);
      await page.evaluate(() => document.fonts.ready);
      if (lang === "ru") {
        await expect(tabs.nth(2)).toHaveAccessibleName("Приватные котировки");
        await expect(tabs.nth(2)).toHaveText("Приватные котировки", {
          useInnerText: true,
        });
      }
      for (const mode of [0, 1, 2]) {
        await tabs.nth(mode).tap();
        for (const width of [320, 360, 375, 393, 430]) {
          await page.setViewportSize({ width, height: 852 });
          const centers = await tabs.evaluateAll((buttons) =>
            buttons.map((button) => {
              const rect = button.getBoundingClientRect();
              return rect.y + rect.height / 2;
            }),
          );
          expect(centers).toHaveLength(3);
          expect(Math.max(...centers) - Math.min(...centers)).toBeLessThan(1);
          const controls = header.locator(".swap-ticket-controls button");
          await expect(controls).toHaveCount(mode === 2 ? 1 : 2);
          const lastTab = (await tabs.last().boundingBox())!;
          for (const control of await controls.all()) {
            const box = (await control.boundingBox())!;
            expect(box.x).toBeGreaterThanOrEqual(lastTab.x + lastTab.width);
            expect(Math.abs(box.y + box.height / 2 - centers[0])).toBeLessThan(
              1,
            );
          }
          expect(
            await header.evaluate((el) => el.scrollWidth - el.clientWidth),
          ).toBe(0);
          // The pricing label ends the Sell label's row, on one line, set as the balance.
          const sell = page.locator(".swap-amount-card").first();
          const parts = await sell.evaluate((el) => {
            const read = (selector: string) => {
              const node = el.querySelector(selector)!;
              const { left, right, top, bottom } = node.getBoundingClientRect();
              const { fontSize, fontWeight, color } = getComputedStyle(node);
              const style = { fontSize, fontWeight, color };
              return { left, right, middle: (top + bottom) / 2, style };
            };
            return {
              title: read(".swap-card-label"),
              label: read(".trade-visibility button > span"),
              icon: read(".trade-visibility svg"),
              foot: read(".swap-card-foot"),
              balance: read(".swap-balance"),
              lines: el
                .querySelector(".trade-visibility button > span")!
                .getClientRects().length,
            };
          });
          expect(parts.lines).toBe(1);
          expect(parts.label.style).toEqual(parts.balance.style);
          expect(parts.label.left).toBeGreaterThan(parts.title.right);
          expect(
            Math.abs(parts.label.middle - parts.title.middle),
          ).toBeLessThanOrEqual(1);
          expect(parts.icon.left).toBeGreaterThanOrEqual(parts.label.right);
          expect(
            Math.abs(parts.icon.right - parts.foot.right),
          ).toBeLessThanOrEqual(1);
        }
      }
      await tabs.nth(1).tap();
      const toggle = header.locator(".swap-market-toggle");
      for (const state of ["false", "true"]) {
        await toggle.tap();
        await expect(toggle).toHaveAttribute("aria-expanded", state);
        await expect(toggle).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      }
      if (lang === "ru") {
        await page.setViewportSize({ width: 1440, height: 1000 });
        await expect(
          page.getByRole("button", {
            name: "Подтверждение происхождения средств",
          }),
        ).toHaveText("PDF-отчёт");
      }
    });
  }
});
