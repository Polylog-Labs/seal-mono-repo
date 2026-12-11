import { expect, test, type Page } from "./fixtures/test";
import mock from "../test-support/fork-deployment.ts";

/** The pool's USDC position in Aave, the one the fixture's withdrawal spends. */
const usdcAave = mock.walletDeployment.positions.find(
  (position) => position.symbol === "USDC" && position.mode === "aave",
)!;

/**
 * USDC held idle and in Aave (fixtures/split-funds-view.tsx): the Swap ticket and the Shield card name
 * the position they spend, start from the larger, and say why an amount doesn't fit, with a way
 * out, before any proof.
 */
const fixture = (query: string) => `/e2e/fixtures/split-funds.html?${query}`;
const viewports = [
  ["desktop", { width: 1280, height: 1000 }],
  ["phone", { width: 390, height: 900 }],
] as const;

async function open(
  page: Page,
  query: string,
  viewport: (typeof viewports)[number][1],
) {
  await page.setViewportSize(viewport);
  // No network: prices, quotes and rates are not this test's subject.
  await page.route("https://**/*", (route) => route.abort());
  await page.route("**/api/**", (route) => route.abort());
  await page.goto(fixture(query));
}

/** Nothing runs off the side of the page. */
async function expectFits(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  for (const selector of [
    ".funds-from",
    ".funds-shortfall",
    ".swap-balance-actions",
    ".shield-balance-actions",
  ])
    for (const box of await page
      .locator(selector)
      .evaluateAll((list) =>
        list.map((el) => el.getBoundingClientRect().toJSON()),
      )) {
      expect(box.x, selector).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width, selector).toBeLessThanOrEqual(
        page.viewportSize()!.width,
      );
    }
}

const events = (page: Page) =>
  page.evaluate(
    () => (window as unknown as { fixtureEvents: unknown[] }).fixtureEvents,
  );

for (const [name, viewport] of viewports) {
  test(`swap: names the position, starts from the larger, and a split amount offers the way out (${name})`, async ({
    page,
  }, info) => {
    await open(page, "view=swap", viewport);
    const balance = page.locator(".swap-balance");
    const from = page.getByRole("group", { name: "Sell from" });
    const amount = page.getByRole("textbox", { name: "Swap amount" });
    const submit = page.locator(".swap-page-review");
    // The ticket opened on Aave; the larger balance, idle, is where it starts.
    await expect(balance).toHaveText("Balance: 1,993.94 · Idle");
    await expect(from.getByRole("button")).toHaveText([
      "Idle 1,993.94",
      "Aave 897.336728",
    ]);
    await expect(
      from.getByRole("button", { name: "Idle 1,993.94" }),
    ).toHaveAttribute("aria-pressed", "true");
    await page.screenshot({ path: info.outputPath(`swap-${name}.png`) });

    // Aave picked by hand: its balance, and Max sells exactly it.
    await from.getByRole("button", { name: /^Aave/ }).click();
    await expect(balance).toHaveText("Balance: 897.336728 · Aave");
    await page.getByRole("button", { name: "MAX", exact: true }).click();
    await expect(amount).toHaveValue("897.336728");
    await expect(page.locator(".funds-shortfall")).toHaveCount(0);

    // More than Aave holds, less than idle: said, with both ways out.
    await amount.fill("1000");
    const note = page.getByRole("status").filter({ hasText: "is split" });
    await expect(note).toContainText(
      "Your USDC is split: 897.33 in Aave, 1,993.94 idle.",
    );
    await expect(note.getByRole("button")).toHaveText([
      "Sell from Idle",
      "Sell 897.33 from Aave",
    ]);
    await expect(submit).toHaveText("Insufficient USDC · Aave balance");
    await expect(submit).toBeDisabled();
    await expectFits(page);
    await page.screenshot({
      path: info.outputPath(`swap-split-${name}.png`),
    });
    await note.getByRole("button", { name: "Sell from Idle" }).click();
    await expect(balance).toHaveText("Balance: 1,993.94 · Idle");
    await expect(amount).toHaveValue("1000");
    await expect(page.locator(".funds-shortfall")).toHaveCount(0);
    await expect(submit).not.toHaveText(/Insufficient/);
    // The pick stays while the amount changes.
    await amount.fill("50");
    await expect(balance).toHaveText("Balance: 1,993.94 · Idle");

    // More than either: one at a time, the larger first.
    await amount.fill("2500");
    await expect(note).toContainText(
      "Your USDC is split: 1,993.94 idle, 897.33 in Aave. Sell from one at a time.",
    );
    await note.getByRole("button", { name: "Sell 897.33 from Aave" }).click();
    await expect(amount).toHaveValue("897.336728");
    await expect(balance).toHaveText("Balance: 897.336728 · Aave");

    // Limit shares the card: the same names and the same way out.
    await page.getByRole("button", { name: "Limit", exact: true }).click();
    await expect(balance).toHaveText("Balance: 897.336728 · Aave");
    await amount.fill("1200");
    await expect(note.getByRole("button")).toHaveText([
      "Sell from Idle",
      "Sell 897.33 from Aave",
    ]);
    await expectFits(page);
    await page.screenshot({
      path: info.outputPath(`limit-split-${name}.png`),
    });

    // Private quotes too.
    await page
      .getByRole("button", { name: "Private quotes", exact: true })
      .click();
    await expect(balance).toHaveText("Balance: 897.336728 · Aave");
    await expect(note.getByRole("button")).toHaveText([
      "Sell from Idle",
      "Sell 897.33 from Aave",
    ]);
    await expect(submit).toHaveText("Insufficient USDC · Aave balance");
    await note.getByRole("button", { name: "Sell from Idle" }).click();
    await expect(balance).toHaveText("Balance: 1,993.94 · Idle");
    await expect(page.locator(".funds-shortfall")).toHaveCount(0);
    await expectFits(page);
    await page.screenshot({
      path: info.outputPath(`private-quotes-${name}.png`),
    });
  });

  test(`swap: an open order holding the notes is said, with cancel or the free amount (${name})`, async ({
    page,
  }, info) => {
    await open(page, "view=swap&case=held", viewport);
    const balance = page.locator(".swap-balance");
    const amount = page.getByRole("textbox", { name: "Swap amount" });
    await expect(balance).toHaveText(
      "Balance: 1,893.94 · Idle · 100 in orders",
    );
    await amount.fill("1950");
    const note = page.getByRole("status").filter({ hasText: "open order" });
    await expect(note).toHaveText(
      /^100\.00 USDC is held by an open order until it fills or expires \(in 3 min\)\./,
    );
    await expect(note).not.toContainText("split");
    await expect(note.getByRole("button")).toHaveText([
      "Sell 1,893.94 instead",
      "Cancel the order",
    ]);
    await expectFits(page);
    await page.screenshot({ path: info.outputPath(`swap-held-${name}.png`) });
    await note.getByRole("button", { name: "Cancel the order" }).click();
    expect(await events(page)).toEqual([
      { cancel: expect.stringMatching(/aa$/) },
    ]);
    await note.getByRole("button", { name: "Sell 1,893.94 instead" }).click();
    await expect(amount).toHaveValue("1893.94");
    await expect(page.locator(".funds-shortfall")).toHaveCount(0);
  });

  test(`shield: withdraw names the position, has Max, and the Overview's total says why and what to do (${name})`, async ({
    page,
  }, info) => {
    await open(page, "view=shield&case=held", viewport);
    await page.getByRole("tab", { name: "Withdraw" }).click();
    const card = page.locator(".shield-card");
    const balance = card.locator(".shield-balance");
    const amount = card.getByRole("textbox", { name: "Amount" });
    const from = card.getByRole("group", { name: "Withdraw from" });
    const max = card.getByRole("button", { name: "MAX", exact: true });
    const submit = card.getByRole("button", { name: /^Withdraw/ }).last();
    await expect(balance).toHaveText(
      "Shielded: $1,893.94 · Idle · $100.00 in orders",
    );
    await expect(max).toBeVisible();
    await expect(from.getByRole("button")).toHaveText([
      "Idle $1,893.94",
      "Aave $897.33",
    ]);
    await page.screenshot({ path: info.outputPath(`shield-${name}.png`) });

    // The Overview's total, typed: split across two positions, and 100 held by an order.
    await amount.fill("2891.27");
    const note = card.getByRole("status").filter({ hasText: "split" });
    await expect(note.locator("p")).toHaveText([
      "Your USDC is split: $1,893.94 idle, $897.33 in Aave. Withdraw from one at a time.",
      "$100.00 is held by an open order until it fills or expires (in 3 min).",
    ]);
    await expect(note.getByRole("button")).toHaveText([
      "Withdraw $1,893.94 from Idle",
      "Withdraw $897.33 from Aave",
      "Cancel the order",
    ]);
    await expect(card).not.toContainText("exceeds your available balance");
    await expect(card).not.toContainText("More than your shielded balance");
    await expect(submit).toBeDisabled();
    await expectFits(page);
    await page.screenshot({
      path: info.outputPath(`shield-split-held-${name}.png`),
      fullPage: true,
    });

    // From Aave: Max fills its balance, rounded down, and the withdrawal names it.
    await note
      .getByRole("button", { name: "Withdraw $897.33 from Aave" })
      .click();
    await expect(amount).toHaveValue("897.336728");
    await expect(balance).toHaveText("Shielded: $897.33 · Aave");
    await expect(
      from.getByRole("button", { name: "Aave $897.33" }),
    ).toHaveAttribute("aria-pressed", "true");
    await expect(card.locator(".funds-shortfall")).toHaveCount(0);
    await card.getByRole("button", { name: /Choose a wallet/ }).click();
    await page.getByRole("option", { name: /Connected wallet/ }).click();
    await submit.click();
    const [withdrawal] = (await events(page)) as {
      withdraw: { position: string; value: string };
    }[];
    expect(withdrawal.withdraw.value).toBe("897.336728");
    expect(withdrawal.withdraw.position).toBe(usdcAave.id);

    // Back to idle: more than it can pay while the order holds 100 of it.
    await from.getByRole("button", { name: /^Idle/ }).click();
    await max.click();
    await expect(amount).toHaveValue("1893.94");
    await amount.fill("1950");
    const held = card.getByRole("status").filter({ hasText: "open order" });
    await expect(held.locator("p")).toHaveText([
      "$100.00 is held by an open order until it fills or expires (in 3 min).",
    ]);
    await expect(held.getByRole("button")).toHaveText([
      "Withdraw $1,893.94 instead",
      "Cancel the order",
    ]);
    await held.getByRole("button", { name: "Cancel the order" }).click();
    expect((await events(page)).at(-1)).toEqual({
      cancel: expect.stringMatching(/aa$/),
    });
    await expectFits(page);
    await page.screenshot({
      path: info.outputPath(`shield-held-${name}.png`),
    });
  });
}

test("shield: the deposit side has the same Max", async ({ page }) => {
  await open(page, "view=shield", viewports[0][1]);
  const card = page.locator(".shield-card");
  await expect(card.locator(".shield-balance")).toHaveText("Wallet: $50.00");
  await card.getByRole("button", { name: "MAX", exact: true }).click();
  await expect(card.getByRole("textbox", { name: "Amount" })).toHaveValue("50");
});

test("a sync keeps the position shown, unless it is drained", async ({
  page,
}) => {
  await open(page, "view=swap", viewports[0][1]);
  const balance = page.locator(".swap-balance");
  await expect(balance).toHaveText("Balance: 1,993.94 · Idle");
  const sync = (idle: bigint, aave: bigint) =>
    page.evaluate(
      ([i, a]) =>
        (
          window as unknown as {
            fixtureSync: (idle: string, aave: string) => void;
          }
        ).fixtureSync(i, a),
      [String(idle), String(aave)],
    );
  // Idle is now the smaller: the ticket stays on it.
  await sync(500_000000n, 897_336728n);
  await expect(balance).toHaveText("Balance: 500 · Idle");
  await expect(
    page.getByRole("group", { name: "Sell from" }).getByRole("button"),
  ).toHaveText(["Idle 500", "Aave 897.336728"]);
  // Idle drained: the sale moves to the position that holds the token.
  await sync(0n, 897_336728n);
  await expect(balance).toHaveText("Balance: 897.336728 · Aave");
  await expect(page.getByRole("group", { name: "Sell from" })).toHaveCount(0);
});

test("the dark theme keeps the switch and the note readable", async ({
  page,
}, info) => {
  await open(page, "view=swap&case=held&amount=2500", viewports[1][1]);
  await page.evaluate(() => localStorage.setItem("seal:appearance", "blue"));
  await page.reload();
  await expect(page.locator(".funds-shortfall")).toBeVisible();
  await page.screenshot({ path: info.outputPath("swap-dark-phone.png") });
  await page.goto(fixture("view=shield&case=held"));
  await page.getByRole("tab", { name: "Withdraw" }).click();
  await page
    .locator(".shield-card")
    .getByRole("textbox", { name: "Amount" })
    .fill("2891.27");
  await expect(page.locator(".funds-shortfall")).toBeVisible();
  await page.screenshot({ path: info.outputPath("shield-dark-phone.png") });
});
