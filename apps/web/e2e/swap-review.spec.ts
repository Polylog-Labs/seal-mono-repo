import { expect, test, type Locator, type Page } from "./fixtures/test";

/**
 * A swap's review and its "Placing swap" state, as the Swap page shows them: amounts at the
 * app's precision with the exact amount on hover, hero rows that never run past their card, and
 * Order terms as short one-line rows. See fixtures/swap-review.tsx.
 */
const fixture = (query = "") => `/e2e/fixtures/swap-review.html${query}`;
const shotDir = process.env.SEAL_SWAP_REVIEW_SHOTS;
/** With SEAL_SWAP_REVIEW_SHOTS=<dir>: the review as shown. */
const shot = async (page: Page, name: string) => {
  if (shotDir)
    await page.screenshot({
      path: `${shotDir}/${name}.png`,
      animations: "disabled",
    });
};

const review = (page: Page) =>
  page.locator(".funds-review").filter({ has: page.locator(".review-trade") });

/** The terms as "label value" lines. */
const lines = (terms: Locator) =>
  terms
    .locator(".swap-detail")
    .evaluateAll((rows) =>
      rows.map((row) =>
        [row.querySelector("dt"), row.querySelector("dd")]
          .map((cell) => cell?.textContent?.trim())
          .join(" "),
      ),
    );

/** Every hero amount sits inside its row, and every row inside the card. */
async function fits(page: Page) {
  const overflow = await review(page).evaluate((root) => {
    const card = root.getBoundingClientRect();
    return [...root.querySelectorAll(".review-trade-leg")].flatMap((leg) => {
      const box = leg.getBoundingClientRect();
      const amount = leg.querySelector("strong")!.getBoundingClientRect();
      return [
        leg.scrollWidth > leg.clientWidth && "row scrolls",
        amount.right > box.right + 0.5 && "amount past its row",
        amount.left < box.left - 0.5 && "amount before its row",
        box.right > card.right + 0.5 && "row past the card",
      ].filter(Boolean) as string[];
    });
  });
  expect(overflow).toEqual([]);
}

/** How many lines each term's value takes. */
const valueLines = (terms: Locator) =>
  terms.locator(".swap-detail dd").evaluateAll((cells) =>
    cells.map((cell) => {
      const range = document.createRange();
      range.selectNodeContents(cell);
      return new Set(
        [...range.getClientRects()].map((rect) => Math.round(rect.top)),
      ).size;
    }),
  );

for (const [name, viewport] of [
  ["desktop", { width: 1280, height: 1000 }],
  ["phone", { width: 390, height: 900 }],
] as const) {
  test(`a swap's review: amounts at six decimals, inside the card, short terms (${name})`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.goto(fixture());
    const card = review(page);
    await expect(card).toBeVisible();
    const legs = card.locator(".review-trade-leg");
    await expect(legs.nth(0)).toHaveText(/Sell\s*100 USDT/);
    await expect(legs.nth(1)).toContainText("Receive at least");
    const minimum = legs.nth(1).locator("strong");
    await expect(minimum).toHaveText("99.19161 DAI");
    // The exact amount stays a hover away.
    await expect(minimum).toHaveAttribute("title", "99.191610596423536572 DAI");
    await fits(page);
    const terms = page.getByRole("complementary", {
      name: "Transaction review",
    });
    await expect(terms.getByText("Order terms")).toBeVisible();
    const today = await page.evaluate(() =>
      new Date(Date.now() + 300_000).toLocaleTimeString("en-US", {
        hour: "numeric",
        minute: "2-digit",
      }),
    );
    // The arithmetic first: the quote, each fee with its token, the expected amount after them,
    // then in bold the least you receive. No protocol fee row while it is 0, and gas is said once:
    // the solver sends the swap's only transaction, its fill, so its gas is the Solver gas row.
    expect(await lines(terms)).toEqual([
      "Market quote 99.69306 DAI",
      "Solver gas −0.003 DAI",
      "Relayer fee None",
      "Expected 99.69006 DAI",
      "You receive at least 99.19161 DAI",
      "Auction 99.69006 → 99.19161 DAI over 60 s",
      "Fill Whole order, any solver",
      `Expires ${new Date(Date.now() + 300_000).getDate() === new Date().getDate() ? "Today" : "Tomorrow"}, ${today}`,
    ]);
    await expect(
      terms.locator(".swap-detail", { hasText: "Solver gas" }).locator("dd"),
    ).toHaveAttribute(
      "title",
      "0.003 DAI, charged in DAI. The swap’s one transaction is the solver’s fill, and the solver pays its gas: the auction opens below the quote by it.",
    );
    await expect(terms.locator(".swap-detail-primary")).toHaveText(
      "You receive at least99.19161 DAI",
    );
    // What the auction is: a tooltip, not a paragraph.
    await expect(
      terms.locator(".swap-detail", { hasText: "Auction" }).locator("dd"),
    ).toHaveAttribute(
      "title",
      "Opens at 99.690060849597414636 DAI: the quote less fees and solver gas. Falls to your minimum over 60 seconds.",
    );
    expect(await valueLines(terms)).toEqual(Array(8).fill(1));
    await expect(page.locator("body")).not.toContainText(
      /\d\.\d{7,}|Full fill only|reaches the minimum/,
    );
    await shot(page, `review-${name}`);

    // Placing it: the same amounts and terms beside the proof's progress.
    await page.goto(fixture("?placing=1"));
    await expect(
      page.getByRole("heading", { name: "Placing swap" }),
    ).toBeVisible();
    await expect(
      review(page).locator(".review-trade-leg strong").nth(1),
    ).toHaveText("99.19161 DAI");
    await fits(page);
    expect(await valueLines(terms)).toEqual(Array(8).fill(1));
    await shot(page, `placing-${name}`);
  });

  test(`a seven-figure swap's review still fits its card (${name})`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.goto(fixture("?big=1"));
    const legs = review(page).locator(".review-trade-leg strong");
    await expect(legs.nth(0)).toHaveText("1,234,567.891234 USDT");
    await expect(legs.nth(1)).toHaveText("1,231,098.765432 DAI");
    await expect(legs.nth(1)).toHaveClass(/is-long/);
    await fits(page);
    // The amount and its symbol keep together on one line.
    const amountLines = await legs.nth(1).evaluate((cell) => {
      const range = document.createRange();
      range.selectNodeContents(cell);
      return new Set(
        [...range.getClientRects()].map((rect) => Math.round(rect.top)),
      ).size;
    });
    expect(amountLines).toBe(1);
    await shot(page, `big-${name}`);
  });

  test(`a limit order's review shares the terms, without an auction (${name})`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.goto(fixture("?order=limit"));
    await expect(
      page.getByRole("heading", { name: "Review limit order" }),
    ).toBeVisible();
    await fits(page);
    const terms = page.getByRole("complementary", {
      name: "Transaction review",
    });
    const rows = await lines(terms);
    // A fill at the limit credits exactly its amount: nothing comes off it.
    expect(rows.slice(0, 3)).toEqual([
      "At your limit 99.19161 DAI",
      "Relayer fee None",
      "You receive exactly 99.19161 DAI",
    ]);
    // No protocol fee row: the solver pays it out of what it makes, never out of this.
    expect(rows.map((row) => row.split(" ")[0])).toEqual([
      "At",
      "Relayer",
      "You",
      "Fill",
      "Expires",
      "Network",
    ]);
    expect(await valueLines(terms)).toEqual(Array(6).fill(1));
    await shot(page, `limit-${name}`);
  });

  test(`a swap split first: the relayer's fee for the split, in the sold token (${name})`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.goto(fixture("?fee=1"));
    await fits(page);
    const terms = page.getByRole("complementary", {
      name: "Transaction review",
    });
    expect((await lines(terms)).slice(0, 5)).toEqual([
      "Market quote 99.69306 DAI",
      "Solver gas −0.003 DAI",
      "Relayer fee 0.278 USDT · on top of your sale",
      "Expected 99.69006 DAI",
      "You receive at least 99.19161 DAI",
    ]);
    await expect(
      terms.locator(".swap-detail", { hasText: "Relayer fee" }).locator("dd"),
    ).toHaveAttribute(
      "title",
      "0.278 USDT, charged in USDT: paid from your USDT on top of what you sell. Nothing comes out of what you receive.",
    );
    await shot(page, `split-fee-${name}`);
  });
}

/**
 * Beside the ticket, a review is as tall as what it shows. It once kept the ticket's height (or
 * an earlier stage's, taller), so a review shorter than the ticket ended in empty space below
 * its Order terms.
 */
test("a docked review ends where its terms end", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1100 });
  await page.goto(fixture("?order=limit"));
  const panel = page.getByRole("dialog", { name: "Review limit order" });
  await expect(panel).toBeVisible();
  const ticket = page.locator(".swap-page-ticket");
  const sizes = async () => {
    const terms = await panel
      .getByRole("complementary", { name: "Transaction review" })
      .evaluate((node) => node.getBoundingClientRect().bottom);
    const box = await panel.evaluate((modal) => ({
      bottom: modal.getBoundingClientRect().bottom,
      padding: parseFloat(getComputedStyle(modal).paddingBottom),
    }));
    return {
      below: Math.round(box.bottom - box.padding - terms),
      ticket: (await ticket.boundingBox())!.height,
      panel: (await panel.boundingBox())!.height,
    };
  };
  // This review is shorter than the ticket beside it.
  await expect.poll(async () => (await sizes()).below).toBeLessThanOrEqual(4);
  const { ticket: tall, panel: short } = await sizes();
  expect(short).toBeLessThan(tall);
});
