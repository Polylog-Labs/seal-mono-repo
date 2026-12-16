import { expect, test, type Page } from "./fixtures/test";
import sandbox from "../public/preview-config.json" with { type: "json" };
import sepolia from "../test-support/fork-deployment.ts";
import walletDeployment from "../test-support/fork-deployment.ts";
import { serveSwapQuotes } from "./swap-quote-fixture";
import { servePublicGas } from "./public-gas-fixture";
import { navigateMobile } from "./mobile-navigation";
import { openSandboxDeposit } from "./fixtures/account-setup";
import { accountCatalog } from "./fixtures/seal-pool";
import { testXWingKey } from "../test-support/xwing-key";

async function setup(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem("seal:appearance", "blue");
    // The SEAL feed is opt-in (on-chain prices are the default): chosen here.
    localStorage.setItem("seal:price-source:v1", "binance");
  });
  // Prices come only from the stubbed SEAL feed below.
  await page.route("https://data-api.binance.vision/**", (route) =>
    route.abort(),
  );
  await page.route("**/api/market?kind=rates*", (route) =>
    route.fulfill({
      json: {
        rates: sandbox.tokens.map((t) => ({
          symbol: t.symbol,
          apr: 0.04,
          fetchedAt: Date.now(),
        })),
      },
    }),
  );
  await page.route("**/api/market?kind=prices*", (route) =>
    route.fulfill({
      json: {
        quotes: {
          USDC: { usd: 1, updatedAt: Date.now() },
          USDT: { usd: 1, updatedAt: Date.now() },
        },
      },
    }),
  );
  await serveSwapQuotes(page);
  // UI tests replace only the expensive local benchmark. Nothing is submitted.
  // After an edit Vite serves the module with a `?t=` stamp; match it too.
  await page.route(/\/src\/benchmark-proofs\.ts(?:\?|$)/, (route) =>
    route.fulfill({
      contentType: "application/javascript",
      body: `
    export async function runBenchmarkProof(...args) { window.__proofExecutor = args[5]; args[2]("Verified", { id: "ui-test", status: "complete", elapsedMs: 1 }); }
  `,
    }),
  );
}
for (const width of [390, 1440]) {
  test(`overview spacing and limit order lifecycle at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 1000 });
    await setup(page);
    const relayRequests: string[] = [];
    page.on("request", (request) => {
      if (request.url().includes("/relay/")) relayRequests.push(request.url());
    });
    await page.goto("/sandbox#overview");
    await expect(page.locator(".overview-middle")).toBeVisible();
    if (width > 760) {
      const middle = await page.locator(".overview-middle").boundingBox();
      const activity = await page.locator(".activity-panel").boundingBox();
      // The same 16px as between the sections above (overview-spacing.spec.ts).
      expect(Math.round(activity!.y - middle!.y - middle!.height)).toBe(16);
    } else {
      // A phone stacks the sections in its own order (assets first): one gap between each.
      const gaps = await page.locator(".app-shell main").evaluate((main) => {
        const boxes = [...main.children]
          .map((child) => child.getBoundingClientRect())
          .filter((box) => box.height > 0)
          .sort((a, b) => a.top - b.top);
        return boxes
          .slice(1)
          .map((box, index) => Math.round(box.top - boxes[index].bottom));
      });
      expect(new Set(gaps).size).toBe(1);
    }
    await page.goto("/sandbox#swap");
    const ticket = page.locator(".swap-page-ticket");
    const orders = page.getByRole("region", {
      name: "Your limit orders",
      exact: true,
    });
    await expect(ticket).toBeVisible();
    await expect(orders).toHaveCount(0);
    await ticket.getByRole("button", { name: "Limit", exact: true }).click();
    const depth = page.getByRole("complementary", { name: "Order book" });
    const toggle = ticket.getByRole("button", {
      name: "Order book and orders",
    });
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(depth.locator(".book-depth").first()).toBeVisible();
    await expect(orders).toBeVisible();
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(depth).toHaveCount(0);
    await expect(orders).toHaveCount(0);
    const review = ticket.getByRole("button", { name: "Review limit order" });
    const sell = ticket.getByLabel("Swap amount", { exact: true });
    const buyAmount = ticket.getByLabel("Buy amount (minimum receive)", {
      exact: true,
    });
    const price = ticket.getByRole("textbox", {
      name: "When 1 USDC is worth",
    });
    const relative = ticket.getByRole("group", {
      name: "Price relative to market",
    });
    // The limit price starts at the market; the buy amount follows it.
    await expect(price).toHaveValue("1");
    await expect(
      relative.getByRole("button", { name: "Market", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
    await expect(review).toBeDisabled();
    await sell.fill("100");
    await expect(buyAmount).toHaveValue("100");
    await expect(review).toBeEnabled();
    await relative.getByRole("button", { name: "+1%" }).click();
    await expect(price).toHaveValue("1.01");
    await expect(buyAmount).toHaveValue("101");
    // Typing the buy amount sets the price, which a new sell amount keeps.
    await buyAmount.fill("102");
    await expect(price).toHaveValue("1.02");
    await expect(
      relative.getByRole("button", { name: "+2.00%" }),
    ).toHaveAttribute("aria-pressed", "false");
    await sell.fill("50");
    await expect(buyAmount).toHaveValue("51");
    await sell.fill("100");
    await expect(buyAmount).toHaveValue("102");
    await ticket
      .getByRole("button", { name: "Show price in USDC per USDT" })
      .click();
    await expect(
      ticket.getByRole("textbox", { name: "When 1 USDT is worth" }),
    ).toHaveValue("0.98039216");
    await ticket
      .getByRole("button", { name: "Show price in USDT per USDC" })
      .click();
    await expect(price).toHaveValue("1.02");
    const expiryChoices = ticket.getByRole("group", { name: "Expiry" });
    await expect(
      expiryChoices.getByRole("button", { name: "30 min" }),
    ).toHaveAttribute("aria-pressed", "true");
    await expiryChoices.getByRole("button", { name: "Custom" }).click();
    const expiry = ticket.getByRole("textbox", { name: "Expires in" });
    const unit = ticket.getByRole("button", { name: /^Expiry unit/ });
    const unitMenu = ticket.getByRole("listbox", { name: "Expiry unit" });
    await expect(expiry).toHaveValue("30");
    await expect(unit).toHaveText("Minutes");
    await unit.press("ArrowDown");
    await expect(
      unitMenu.getByRole("option", { name: "Minutes" }),
    ).toBeFocused();
    await page.keyboard.press("End");
    await expect(unitMenu.getByRole("option", { name: "Days" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(unit).toBeFocused();
    await expect(unitMenu).toHaveCount(0);
    await expiry.fill("0");
    await expect(review).toBeDisabled();
    const duration =
      width === 390
        ? { unit: "Days", amount: "7", label: "7 days", minutes: 7 * 1440 }
        : { unit: "Minutes", amount: "45", label: "45 minutes", minutes: 45 };
    await unit.click();
    await unitMenu.getByRole("option", { name: duration.unit }).click();
    await expect(unit).toHaveText(duration.unit);
    await expiry.fill(duration.amount);
    const now = Math.floor(Date.now() / 1000) * 1000;
    await page.clock.setFixedTime(now);
    await review.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toHaveAccessibleName("Review limit order");
    await expect(dialog).toContainText(duration.label);
    await expect(dialog).toContainText("100 USDC");
    await expect(dialog).toContainText("102 USDT");
    await expect(dialog).toContainText("1 USDT ≈ 0.98039216 USDC");
    await expect(dialog).toContainText("Total debit on fill");
    await expect(dialog).toContainText("ZK Intent Service");
    const panel = (await dialog.boundingBox())!;
    expect(panel.width).toBeLessThanOrEqual(480);
    if (width > 1020) {
      // Docked beside the ticket, within its row.
      const card = (await ticket.boundingBox())!;
      expect(panel.x).toBeGreaterThanOrEqual(card.x + card.width);
      expect(Math.abs(panel.y - card.y)).toBeLessThanOrEqual(2);
      expect(panel.height).toBeLessThanOrEqual(card.height + 2);
    }
    await dialog.getByRole("button", { name: "Edit order" }).click();
    await expect(review).toBeFocused();
    await expect(buyAmount).toHaveValue("102");
    await expect(expiry).toHaveValue(duration.amount);
    await review.click();
    await dialog.getByRole("button", { name: "Generate order proof" }).click();
    await expect(dialog).toContainText(
      "Proof prepared for the demo intent service",
    );
    expect(await page.evaluate(() => (window as any).__proofExecutor)).toMatch(
      /0004$/,
    );
    await dialog.getByRole("button", { name: "Simulate submission" }).click();
    await expect(dialog).toContainText("Demo limit order placed");
    await dialog.getByRole("button", { name: "View orders" }).click();
    // A new order opens the order book beside the ticket, with the order in it.
    await expect(orders).toContainText("Open");
    await expect(orders).toBeFocused();
    await page.reload();
    await ticket.getByRole("button", { name: "Limit", exact: true }).click();
    await expect(
      ticket.getByRole("button", { name: "Order book and orders, 1 open" }),
    ).toHaveAttribute("aria-expanded", "true");
    await expect(depth).toBeVisible();
    await expect(orders).toContainText("Open");
    await orders.getByRole("button", { name: "Simulate fill" }).click();
    await orders.getByRole("tab", { name: "Order history" }).click();
    await expect(orders).toContainText("Filled");
    const saved = await page.evaluate(
      () =>
        JSON.parse(
          localStorage.getItem(
            Object.keys(localStorage).find((k) =>
              k.startsWith("seal:demo-account:v3:"),
            )!,
          )!,
        ).account,
    );
    expect(saved.orders[0].status).toBe("filled");
    expect(saved.orders[0].expiresAt).toBe(now + duration.minutes * 60_000);
    expect(saved.activity[0]).toMatchObject({
      kind: "swap",
      received: "102000000",
    });
    expect(relayRequests).toEqual([]);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
  });
}

test("sandbox submission method reaches the proof and review for both choices", async ({
  page,
}) => {
  // Keep both methods under the fee limit, independent of live network prices.
  await servePublicGas(page);
  await setup(page);
  await page.goto("/sandbox#overview");
  for (const method of ["Wallet", "ZK Intent Service"]) {
    await openSandboxDeposit(page);
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("radio", { name: new RegExp(method) }).check();
    await dialog.getByLabel("You deposit", { exact: true }).fill("100");
    await dialog.getByRole("button", { name: /Review deposit/i }).click();
    await dialog.getByRole("button", { name: /Confirm demo deposit/i }).click();
    await expect(dialog).toContainText(
      method === "Wallet"
        ? "Proof prepared for your demo wallet"
        : "Proof prepared for the demo intent service",
    );
    // A deposit creates a commitment without a spend proof: no proof runs for it.
    expect(
      await page.evaluate(() => (window as any).__proofExecutor),
    ).toBeUndefined();
    await dialog.getByRole("button", { name: "Simulate submission" }).click();
    await expect(dialog).toContainText(/complete|deposited/i);
    await dialog.getByRole("button", { name: /Back to account/ }).click();
  }
});

/** `limitOrders`: an intent adapter and an order hub. */
async function expectNetworkUi(page: Page, offers: { limitOrders: boolean }) {
  const go = async (name: string) => {
    if (page.viewportSize()!.width <= 760) return navigateMobile(page, name);
    await page
      .getByRole("navigation", { name: "Main navigation" })
      .getByRole("button", { name, exact: true })
      .click();
  };
  await expect(
    page.getByRole("heading", { name: "Overview", exact: true }),
  ).toBeVisible();
  // Signed out, the phone keeps the same deposit tile as a funded account.
  if (page.viewportSize()!.width <= 760) {
    await expect(
      page.getByRole("region", { name: "Before you start" }),
    ).toBeVisible();
    await expect(
      page
        .getByRole("navigation", { name: "Account actions" })
        .getByRole("button", { name: "Deposit", exact: true }),
    ).toBeEnabled();
  } else {
    await expect(
      page.getByRole("button", { name: "Create account", exact: true }),
    ).toBeEnabled();
    await expect(
      page.getByRole("button", {
        name: /^(Get started|Deposit|Deposit assets)$/,
      }),
    ).toHaveCount(0);
  }
  await expect(
    page.getByRole("button", {
      name: "Already have an account? Open or restore it",
    }),
  ).toBeEnabled();

  await go("Swap");
  const ticket = page.getByRole("region", { name: "Swap assets" });
  const orders = page.getByRole("region", { name: "Your limit orders" });
  await expect(orders).toHaveCount(0);
  await ticket.getByRole("button", { name: "Limit", exact: true }).click();
  await ticket.getByLabel("Swap amount", { exact: true }).fill("100");
  await ticket.getByLabel("Buy amount (minimum receive)").fill("102");
  await expect(
    ticket.getByRole("textbox", { name: "When 1 USDC is worth" }),
  ).toHaveValue("1.02");
  await ticket
    .getByRole("group", { name: "Expiry" })
    .getByRole("button", { name: "Custom" })
    .click();
  const unit = ticket.getByRole("button", { name: /^Expiry unit/ });
  await unit.click();
  await ticket.getByRole("option", { name: "Days" }).click();
  await ticket.getByRole("textbox", { name: "Expires in" }).fill("7");
  await expect(unit).toHaveText("Days");
  // Signed out, the ticket's button opens the account first.
  await expect(
    ticket.getByRole("button", { name: "Open account" }),
  ).toBeEnabled();
  await expect(ticket).toContainText(
    offers.limitOrders
      ? "Fills in full at your limit price or better."
      : "Limit order placement is unavailable on this deployment.",
  );

  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(page.viewportSize()!.width);
}

for (const width of [390, 1440]) {
  test(`Sepolia shows the shared controls at ${width}px`, async ({ page }) => {
    await setup(page);
    await page.setViewportSize({ width, height: 1000 });
    // The synthetic Sepolia catalog, whichever file this server serves it from.
    await page.route(accountCatalog, (route) =>
      route.fulfill({ json: sepolia }),
    );
    await page.route(`${sepolia.relayerUrl}/**`, (route) =>
      route.fulfill({ status: 503, body: "Unavailable" }),
    );
    await page.goto("/?network=sepolia");
    await expectNetworkUi(page, { limitOrders: true });
  });

  test(`position deployments use the shared shell at ${width}px`, async ({
    page,
  }) => {
    await setup(page);
    await page.setViewportSize({ width, height: 1000 });
    // Only positions: no intent adapter, deposit adapter or mock markets. The app reads the
    // adapters from sealPool (seal-config.ts), so they go from there.
    const config = {
      ...sepolia,
      sealPool: {
        ...sepolia.sealPool!,
        intentAdapter: undefined,
        depositAdapter: undefined,
      },
      proofProfiles: ["small1", "small2", "consolidate8"].map((id) => ({
        id,
        manifestSha256: "a".repeat(64),
        bundlePath: `/proof-bundles/${id}/`,
      })),
      walletDeployment: {
        fromBlock: 0,
        positions: sepolia.tokens.map((t) => ({
          id: t.vault,
          underlying: t.address,
          symbol: t.symbol,
          decimals: t.decimals,
          mode: t.mode,
        })),
      },
    };
    await page.route(accountCatalog, (route) =>
      route.fulfill({ json: config }),
    );
    await page.route(`${sepolia.relayerUrl}/**`, (route) =>
      route.fulfill({ status: 503, body: "Unavailable" }),
    );
    await page.goto("/#overview");
    await expect(page.locator(".app-shell")).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Overview", exact: true }),
    ).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "blue");
    await page.screenshot({
      path: `/tmp/seal-position-overview-${width}.png`,
      fullPage: true,
    });
    await expectNetworkUi(page, { limitOrders: false });
  });
}

test("Sepolia limit orders need the intent adapter and an order hub", async ({
  page,
}) => {
  await setup(page);
  const relayerUrl = "https://sepolia-intents.example.test";
  const hosted = {
    ...walletDeployment,
    relayerUrl,
    relayerTransport: "private-queue",
    relayerDiscoverKey: true,
  };
  let deployment: object = hosted;
  await page.route(accountCatalog, (route) =>
    route.fulfill({ json: deployment }),
  );
  // Limit orders are intents that any solver fills, so the hub needs no order matching.
  await page.route(`${relayerUrl}/relay/info`, (route) =>
    route.fulfill({
      json: {
        chainId: walletDeployment.chainId,
        pool: walletDeployment.pool,
        transport: "private-queue",
        mode: "test-subsidy",
        submissionKey: testXWingKey("12"),
        operations: ["order"],
        orderMatching: false,
      },
    }),
  );
  for (const [next, available] of [
    [hosted, true],
    // No order hub: no relayer at all.
    [
      Object.fromEntries(
        Object.entries(walletDeployment).filter(
          ([key]) => !key.startsWith("relayer") && key !== "transferDelivery",
        ),
      ),
      false,
    ],
    // No intent adapter: the app reads it from sealPool (seal-config.ts).
    [
      {
        ...hosted,
        sealPool: { ...walletDeployment.sealPool!, intentAdapter: undefined },
      },
      false,
    ],
  ] as const) {
    deployment = next;
    await page.goto("/?network=sepolia");
    await page
      .getByRole("navigation", { name: "Main navigation" })
      .getByRole("button", { name: "Swap", exact: true })
      .click();
    const ticket = page.getByRole("region", { name: "Swap assets" });
    await ticket.getByRole("button", { name: "Limit", exact: true }).click();
    await expect(ticket).toContainText(
      available
        ? "Fills in full at your limit price or better."
        : "Limit order placement is unavailable on this deployment.",
    );
    await ticket.getByRole("button", { name: "Swap settings" }).click();
    await expect(
      ticket
        .getByRole("dialog", { name: "Swap settings" })
        .getByRole("switch", { name: /^Earn yield on received assets/ }),
    ).toBeChecked();
    await page.keyboard.press("Escape");
  }
});

for (const width of [390, 1280]) {
  test(`Overview proves Aave conversions and shows the balance-weighted yield at ${width}px`, async ({
    page,
  }) => {
    const mobile = width === 390;
    await page.setViewportSize({ width, height: 844 });
    await setup(page);
    await page.goto("/sandbox#overview");
    const asset = page.getByTestId("asset-USDT");
    const name = asset.getByRole("button", { name: /^USDT/ });
    const apy = asset.getByRole("cell").nth(2);
    const dialog = page.getByRole("dialog");
    const details = mobile
      ? page.getByRole("region", { name: "Tether USD" })
      : dialog;
    const totals = details.locator(
      mobile ? ".asset-page-rate" : ".asset-yield-totals",
    );
    const earn = details.getByRole("button", { name: "Earn with Aave" });
    const stop = details.getByRole("button", {
      name: "Stop earning",
      exact: true,
    });
    async function checkOverview(rate: string) {
      if (mobile) {
        // Finishing a conversion updates the asset screen in place.
        await expect(dialog).toHaveCount(0);
        await expect(totals).toContainText(rate);
        await page
          .getByRole("banner")
          .getByRole("button", { name: "Back" })
          .click();
        await expect(name).toBeFocused();
      }
      await expect(apy).toHaveText(rate);
    }
    await name.click();
    if (mobile) {
      await expect(dialog).toHaveCount(0);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("USDT");
      await expect(earn).toHaveCount(0);
    } else {
      await expect(dialog).toHaveAccessibleName("USDT");
      expect((await dialog.boundingBox())!.height).toBeLessThan(510);
      await expect(earn).toBeDisabled();
    }
    await expect(totals).toContainText("4.08%");
    await expect(details.getByText("0.00% APY", { exact: true })).toBeVisible();
    await stop.click();
    await dialog.getByRole("button", { name: "Max" }).click();
    await expect(dialog.getByLabel("Amount in USDT")).toHaveValue("2500.0");
    await expect(
      dialog.getByRole("radio", { name: /ZK Intent Service/ }),
    ).toBeChecked();
    await dialog.getByRole("button", { name: "Review conversion" }).click();
    await expect(dialog).toHaveAccessibleName("Review · Stop earning");
    await dialog
      .getByRole("button", { name: "Generate conversion proof" })
      .click();
    await expect(dialog).toContainText(
      "Proof prepared for the demo intent service",
    );
    expect(await page.evaluate(() => (window as any).__proofExecutor)).toMatch(
      /0004$/,
    );
    await dialog.getByRole("button", { name: "Simulate submission" }).click();
    await checkOverview("0.00%");

    await page.reload();
    await name.click();
    await expect(totals).toContainText("0.00%");
    if (mobile) await expect(stop).toHaveCount(0);
    else await expect(stop).toBeDisabled();
    await earn.click();
    await dialog.getByRole("radio", { name: /Wallet/ }).check();
    await dialog.getByLabel("Amount in USDT").fill("100");
    await dialog.getByRole("button", { name: "Review conversion" }).click();
    await dialog
      .getByRole("button", { name: "Generate conversion proof" })
      .click();
    await expect(dialog).toContainText("Proof prepared for your demo wallet");
    expect(await page.evaluate(() => (window as any).__proofExecutor)).toMatch(
      /0005$/,
    );
    await dialog.getByRole("button", { name: "Simulate submission" }).click();
    await checkOverview("0.16%");
    await name.click();
    await expect(totals).toContainText("0.16%");
    await expect(
      details.getByText("4.08% net APY", { exact: true }),
    ).toBeVisible();
    await expect(
      details.getByText("2,400 USDT", { exact: true }),
    ).toBeVisible();
    await expect(details.getByText("100 USDT", { exact: true })).toBeVisible();
    await details.getByRole("button", { name: "Deposit", exact: true }).click();
    await expect(dialog.getByLabel("You deposit")).toBeVisible();
    await expect(
      dialog.getByRole("button", { name: "Choose asset" }),
    ).toHaveText("USDT");
  });
}
