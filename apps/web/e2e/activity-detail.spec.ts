import { expect, test, type Page } from "./fixtures/test";
import { mkdir } from "node:fs/promises";
/** Writes a screenshot when SEAL_ACTIVITY_SHOTS names a directory. */
async function shot(page: Page, name: string) {
  const dir = process.env.SEAL_ACTIVITY_SHOTS;
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  // Let the chevron rotation finish before capturing the expanded row.
  await page.waitForTimeout(500);
  await page.screenshot({
    path: `${dir}/${name}-${page.viewportSize()?.width}.png`,
    fullPage: true,
  });
}

/** The Activity list and inline details with a vault's own records: see fixtures/activity-detail.tsx. */
const fixture = (scope: "mine" | "pool") =>
  `/e2e/fixtures/activity-detail.html?scope=${scope}`;
const details = (page: Page) =>
  page.locator(".activity-row-details:not([hidden])");
/** A row by its text, including public rows with no details. */
const row = (page: Page, text: string | RegExp) =>
  page.locator(".account-activity-list .activity-row", { hasText: text });

/** Opens `text`'s row, checks the detail, closes it, and focus is back on the row. */
async function opens(
  page: Page,
  text: string | RegExp,
  check: (panel: ReturnType<typeof details>) => Promise<void>,
  name?: string,
) {
  const target = row(page, text);
  await expect(target).toHaveAttribute("aria-expanded", "false");
  await target.click();
  await expect(target).toHaveAttribute("aria-expanded", "true");
  await check(details(page));
  if (name) await shot(page, name);
  await target.click();
  await expect(details(page)).toHaveCount(0);
  await expect(target).toBeFocused();
}

for (const [name, viewport] of [
  ["desktop", { width: 1440, height: 1000 }],
  ["phone", { width: 390, height: 900 }],
] as const) {
  test(`my activity: each row opens what it was (${name})`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.goto(fixture("mine"));
    const rows = page.locator(".account-activity-list .activity-row");
    await expect(rows).toHaveCount(5);
    // Every row of the account's own is a button with a chevron.
    for (const entry of await rows.all()) {
      await expect(entry).toHaveRole("button");
      await expect(entry.locator(".activity-chevron svg")).toBeVisible();
    }
    await shot(page, "mine-list");
    await opens(
      page,
      "Limit order",
      async (panel) => {
        await expect(panel).toBeVisible();
        await expect(panel.getByText("Filled", { exact: true })).toBeVisible();
        await expect(
          panel.locator("dd", { hasText: "0.0304 WETH" }),
        ).toBeVisible();
        await expect(panel.getByRole("link", { name: /Fill/ })).toHaveAttribute(
          "href",
          /sepolia\.etherscan\.io\/tx\/0x0+f1$/,
        );
      },
      "mine-limit-order",
    );
    // The send's own records say which kind it was, and where it stands.
    await opens(
      page,
      "Private transfer",
      async (panel) => {
        const header = row(page, "Private transfer");
        const separator = await header.evaluate(
          (button) => getComputedStyle(button.parentElement!).borderBottom,
        );
        await expect(header).toHaveCSS("border-bottom", separator);
        await expect(header).toHaveCSS("border-bottom-width", "1px");
        await expect(panel).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
        const body = (await panel.locator(".activity-detail").boundingBox())!;
        const inset = body.x - (await panel.boundingBox())!.x;
        expect(inset).toBeGreaterThanOrEqual(6);
        expect(inset).toBeLessThanOrEqual(12);
        await expect(
          panel.getByRole("heading", { name: "Reclaimable send" }),
        ).toBeVisible();
        await expect(panel.getByText("Not claimed yet")).toBeVisible();
        await expect(panel.locator("dd", { hasText: "Alice" })).toBeVisible();
      },
      "mine-reclaimable-send",
    );
    // The trade's row shows both sides, as its detail does.
    await expect(row(page, "Private quote")).toContainText(
      "500 USDC → 0.1512 WETH",
    );
    await opens(page, "Private quote", async (panel) => {
      await expect(panel).toBeVisible();
      await expect(
        panel.locator("dd", { hasText: "0.1512 WETH" }),
      ).toBeVisible();
    });
    await opens(page, "Withdrawal", async (panel) => {
      await expect(panel).toBeVisible();
      await expect(panel.locator("dd", { hasText: "0.1 USDC" })).toBeVisible();
      await expect(
        panel.locator("dd", { hasText: "Your funding wallet" }),
      ).toBeVisible();
    });
    if (name === "desktop") {
      // Opening a different row collapses the previous one.
      await row(page, "Deposit").click();
      await expect(details(page)).toBeVisible();
      await row(page, "Limit order").click();
      await expect(details(page)).toBeVisible();
      await expect(row(page, "Deposit")).toHaveAttribute(
        "aria-expanded",
        "false",
      );
      await row(page, "Limit order").press("Enter");
      await expect(details(page)).toHaveCount(0);
      await expect(row(page, "Limit order")).toBeFocused();
    }
  });

  test(`pool activity: my private actions open, a stranger's don't (${name})`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.goto(fixture("pool"));
    const rows = page.locator(".account-activity-list .activity-row");
    await expect(rows).toHaveCount(9);
    const hidden = rows.filter({ hasText: "Private action" });
    // The fill, the send, both legs of the trade and two strangers' actions.
    await expect(hidden).toHaveCount(6);
    const mine = hidden.filter({ hasText: "Yours" });
    await expect(mine).toHaveCount(3);
    for (const entry of await mine.all())
      await expect(entry).toHaveRole("button");
    // Strangers', and the maker's leg of the trade: nobody can know what they were.
    const others = hidden.filter({ hasNotText: "Yours" });
    await expect(others).toHaveCount(3);
    for (const entry of await others.all()) {
      await expect(entry).not.toHaveRole("button");
      await expect(entry.locator(".activity-chevron svg")).toHaveCount(0);
    }
    const exits = rows.filter({ hasText: "Withdrawal" });
    await expect(exits.filter({ hasText: "Yours" })).toHaveRole("button");
    await expect(exits.filter({ hasNotText: "Yours" })).not.toHaveRole(
      "button",
    );
    // Every row's transaction on the explorer, beside it: never inside a row's own button.
    const links = page.locator(
      ".activity-row-linked > a.activity-explorer-link",
    );
    await expect(links).toHaveCount(9);
    for (const link of await links.all()) {
      await expect(link).toHaveAttribute(
        "href",
        /^https:\/\/sepolia\.etherscan\.io\/tx\/0x[0-9a-f]{64}$/,
      );
      await expect(link).toHaveAttribute("target", "_blank");
      await expect(link).toHaveAttribute("rel", "noopener noreferrer");
      await expect(link).toHaveAccessibleName(
        /^(Deposit|Withdrawal|Private action) 0x[0-9a-f]{6}…[0-9a-f]{6} on Etherscan$/,
      );
    }
    for (const entry of await rows.all())
      await expect(entry.getByRole("link")).toHaveCount(0);
    // The link of one of my rows sits beside its button, which still opens what it was.
    const own = page
      .locator(".activity-row-linked")
      .filter({ hasText: /240 min ago/ });
    await expect(own.locator(":scope > button.activity-row")).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    await expect(
      own.locator(":scope > a.activity-explorer-link"),
    ).toBeVisible();
    await shot(page, "pool-list");
    // By keyboard: the trade's own leg.
    const trade = mine.filter({ hasText: /90 min ago/ });
    await trade.focus();
    await page.keyboard.press("Enter");
    const panel = details(page);
    await expect(
      panel.getByRole("heading", { name: "Private quote" }),
    ).toBeVisible();
    await expect(panel.locator("dd", { hasText: "500 USDC" })).toBeVisible();
    await shot(page, "pool-trade");
    await trade.press("Space");
    await expect(details(page)).toHaveCount(0);
    await expect(trade).toBeFocused();
    await opens(page, /240 min ago/, async (detail) => {
      await expect(
        detail.getByRole("heading", { name: "Limit order" }),
      ).toBeVisible();
      await expect(detail.getByText("Filled", { exact: true })).toBeVisible();
    });
    // A stranger's row opens nothing.
    await others.first().click();
    await expect(details(page)).toHaveCount(0);
  });
}

/** Every kind of detail, open at once: see `Gallery` in fixtures/activity-detail.tsx. */
test("every kind of detail fits a phone and stays narrow on a wide screen", async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto("/e2e/fixtures/activity-detail.html?scope=gallery");
  const panels = page.locator(".activity-row-details:not([hidden])");
  await expect(panels).toHaveCount(13);
  // Nothing scrolls sideways on a phone, the page or any detail.
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
  for (const panel of await panels.all()) {
    const { scroll, client } = await panel.evaluate((el) => ({
      scroll: el.scrollWidth,
      client: el.clientWidth,
    }));
    expect(scroll).toBeLessThanOrEqual(client);
  }
  await shot(page, "gallery");

  await page.setViewportSize({ width: 1440, height: 1000 });
  for (const group of await page.locator(".activity-row-group").all()) {
    const detail = (await group
      .locator(".activity-row-details")
      .boundingBox())!;
    const text = (await group.locator(".activity-description").boundingBox())!;
    // Under the row's text column, never across the row.
    expect(detail.width).toBeLessThanOrEqual(680);
    expect(Math.abs(detail.x - text.x)).toBeLessThanOrEqual(1);
  }
  // A swap: both sides as its headline, the route beside its status, no "Status" or "When" rows.
  const swap = panels.first();
  await expect(swap.locator(".activity-detail-lead dt")).toHaveText([
    "Sold",
    "Received",
  ]);
  await expect(swap.locator(".activity-detail-meta")).toContainText(
    /Filled.*Market/,
  );
  await expect(swap.locator("dt", { hasText: /^(Status|When)$/ })).toHaveCount(
    0,
  );
  // Each transaction: its explorer link, named, and a copy of its full hash.
  const fill = swap.getByRole("link", { name: /^Fill 0x/ });
  await expect(fill).toHaveAccessibleName(
    /^Fill 0x[0-9a-f]{6}…[0-9a-f]{6} on Etherscan$/,
  );
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const copy = swap.getByRole("button", {
    name: "Copy Fill transaction hash",
  });
  await fill.focus();
  await page.keyboard.press("Tab");
  await expect(copy).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(swap.getByRole("status")).toHaveText("Copied");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(
    /^0x0+d01$/,
  );
});

test("a deposit or transfer shows its token's logo with the action's arrow, and names the token once", async ({
  page,
}) => {
  await page.goto(fixture("mine"));
  const deposit = row(page, "Deposit").first();
  await expect(
    deposit.locator(".activity-icon.is-token .asset-logo img"),
  ).toBeVisible();
  await expect(
    deposit.locator(".activity-icon.is-token .activity-kind-mark.positive"),
  ).toBeVisible();
  const amount = deposit.locator(".activity-amount");
  await expect(amount.locator("strong")).toContainText("USDC");
  // The amount says the token: no second line repeating it.
  await expect(amount.locator(":scope > span")).toHaveCount(0);
  const sent = row(page, "Private transfer").first();
  await expect(
    sent.locator(".activity-icon.is-token .asset-logo"),
  ).toBeVisible();
});
