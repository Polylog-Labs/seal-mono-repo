import { expect, test, type Page } from "./fixtures/test";

/**
 * A market swap after Submit, on the Swap page: published, its auction counting down to the
 * minimum, waiting for a solver with the expiry's countdown, then filled with its transaction, or
 * expired with the funds back in the balance and a way to try again. The review before it says
 * who the trade looks like it came from. See fixtures/market-swap-status.tsx.
 */
const T0 = Date.UTC(2026, 10, 26, 12, 0, 0);
const fixture = (query = "") =>
  `/e2e/fixtures/market-swap-status.html?t0=${T0}${query}`;
const shotDir = process.env.SEAL_MARKET_SWAP_SHOTS;
/** With SEAL_MARKET_SWAP_SHOTS=<dir>: the page as shown. */
const shot = async (page: Page, name: string) => {
  if (shotDir)
    await page.screenshot({
      path: `${shotDir}/${name}.png`,
      animations: "disabled",
      fullPage: true,
    });
};
const PRIVACY =
  "On chain, this trade comes from SEAL, not from you: nobody can see it was yours. Its amounts and timing are public, so how well that hides you depends on how many others use the pool.";

const panel = (page: Page) => page.locator(".market-swap-status");
const progress = (page: Page) =>
  panel(page).getByRole("progressbar", { name: "Transaction progress" });
/** Its buttons, under the terms once it is over. */
const actions = (page: Page) => page.locator(".market-swap-actions");
/** The card ends at the order terms until there are real actions below them. */
async function expectContentFit(page: Page) {
  await expect
    .poll(() =>
      page.locator(".modal.swap-status-panel").evaluate((modal) => {
        const style = getComputedStyle(modal);
        const last =
          modal.querySelector(".market-swap-actions") ??
          modal.querySelector(".action-review")!;
        return Math.abs(
          modal.getBoundingClientRect().bottom -
            parseFloat(style.paddingBottom) -
            parseFloat(style.borderBottomWidth) -
            last.getBoundingClientRect().bottom,
        );
      }),
    )
    .toBeLessThanOrEqual(1);
}

/** Each step as "title|state|detail". */
const steps = (page: Page) =>
  panel(page)
    .locator(".review-steps li")
    .evaluateAll((items) =>
      items.map((item) =>
        [
          item.querySelector("strong")?.firstChild?.textContent?.trim(),
          item.getAttribute("data-state"),
          item.querySelector("small")?.textContent?.trim() ?? "",
        ].join("|"),
      ),
    );
const step = (page: Page, title: string) =>
  panel(page).locator(".review-steps li").filter({ hasText: title });
const dockTitle = (page: Page) =>
  page.locator(".modal-header h2, .panel-page-bar h2");

/** The fixture at T0 + `at` ms, its clock paused there: time moves only when the test says. */
async function open(page: Page, at = 1_000) {
  await page.clock.install({ time: T0 });
  await page.clock.pauseAt(T0 + at);
  await page.goto(fixture());
  await expect(panel(page)).toBeVisible();
}

test("a swap using the full balance does not warn about its own hold while watched", async ({
  page,
}) => {
  await page.clock.install({ time: T0 });
  await page.goto(fixture("&all"));
  await expect(panel(page)).toBeVisible();
  const ticket = page.locator(".swap-page-ticket");
  const submit = ticket.locator(".swap-page-review");
  const note = ticket.locator(".funds-shortfall");
  const amount = ticket.locator("input").first();
  await expect(ticket).toContainText(/Balance: 0/);
  await expect(note).toHaveCount(0);
  await expect(submit).toBeDisabled();
  await expect(submit).toHaveText("Swap in progress");
  await expect(ticket).toBeHidden();
  // Close the tracker to edit. The existing order keeps its hold.
  await page.locator(".modal .close-modal").click();
  await expect(amount).toHaveValue("100");
  await amount.fill("75");
  await expect(note).toContainText("held by an open order");
  await expect(submit).toBeDisabled();
  await amount.fill("100");
  await expect(note).toContainText("held by an open order");
  await expect(
    note.getByRole("button", { name: "Cancel the order" }),
  ).toBeVisible();
  await expect(submit).toContainText("Insufficient");
  await expect(submit).toBeDisabled();
});

test("before it is published, the proof step says what it does and the bar moves from Submit", async ({
  page,
}) => {
  await page.clock.install({ time: T0 });
  await page.goto(fixture("&view=proving&phase=none"));
  await expect(panel(page)).toBeVisible();
  // Present tense while it runs and before; past tense only once done.
  await expect
    .poll(() => steps(page))
    .toEqual([
      "Generating proof|running|Preparing your request…",
      "Publish to solvers|waiting|",
      "Auction|waiting|",
      "Filled by a solver|waiting|",
      "Private balance updated|waiting|",
    ]);
  await expect(progress(page)).toHaveAttribute(
    "aria-valuetext",
    "Generating proof",
  );
  // While proving there is no closing hint or transaction below the bar.
  await expect(
    panel(page).locator(".seal-progress-track:last-child"),
  ).toBeVisible();
  await expectContentFit(page);
  // Preparing moves the bar's first 5% by time, and never fills it.
  await page.clock.runFor(1_000);
  await expect
    .poll(async () =>
      Number(await progress(page).getAttribute("aria-valuenow")),
    )
    .toBeGreaterThanOrEqual(2);
  await page.clock.runFor(60_000);
  expect(
    Number(await progress(page).getAttribute("aria-valuenow")),
  ).toBeLessThan(5);
  // Readying the prover says so; proving is paced by this device's expected time.
  await page.goto(fixture("&view=proving&phase=loading"));
  await expect(step(page, "Generating proof")).toContainText(
    "Preparing proof…",
  );
  await page.goto(fixture("&view=proving&phase=proving"));
  await page.clock.runFor(1_500);
  await expect(step(page, "Generating proof")).toContainText(/\d+% estimated/);
  await expect
    .poll(async () =>
      Number(await progress(page).getAttribute("aria-valuenow")),
    )
    .toBeGreaterThanOrEqual(15);
  await expect(panel(page).locator(".proof-thread-note")).toHaveCount(0);
  // On one thread, it says why.
  await page.goto(fixture("&view=proving&phase=proving&single=1"));
  await expect(panel(page).locator(".proof-thread-note")).toHaveText(
    "Fast mode unavailable: this page isn’t cross-origin isolated. Proving on one thread takes longer.",
  );
  await shot(page, "proving-single");
});

for (const [name, viewport] of [
  ["desktop", { width: 1280, height: 1000 }],
  ["phone", { width: 390, height: 900 }],
] as const) {
  test(`the review says the trade comes from the pool, not from you (${name})`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.goto(fixture("&view=review"));
    const note = page.locator(".funds-review .fine-print");
    await expect(note).toContainText(
      "The order is published without your address or balance.",
    );
    await expect(note).toContainText(PRIVACY);
    await shot(page, `review-${name}`);
    // A limit order's review says the same, beside its price.
    await page.goto(fixture("&view=review&order=limit"));
    await page
      .locator(".review-amount-caption")
      .getByRole("button", { name: "How it works" })
      .click();
    await expect(page.getByRole("tooltip")).toContainText(PRIVACY);
    // Escape dismisses the explanation first, then goes back to the ticket.
    await page.keyboard.press("Escape");
    await expect(page.getByRole("tooltip")).toBeHidden();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toBeHidden();
  });

  test(`a swap's status: published, the auction's countdown, waiting, then filled with its transaction (${name})`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await open(page);
    await expect(dockTitle(page)).toHaveText("Swap in progress");
    const statusPanel = page.locator(".modal.swap-status-panel");
    await page.evaluate(() => document.fonts.ready);
    const geometry = () =>
      panel(page).evaluate((element) => {
        const card = element.getBoundingClientRect();
        const steps = element
          .querySelector(".review-steps")!
          .getBoundingClientRect();
        const bar = element
          .querySelector(".seal-progress-track")!
          .getBoundingClientRect();
        return [card.height, steps.height, bar.top - card.top];
      });
    const initial = await geometry();
    await expect(statusPanel).toHaveCSS("box-shadow", "none");
    await expect(statusPanel).toHaveCSS("background-image", "none");
    await expect
      .poll(() => steps(page))
      .toEqual([
        "Proof generated|done|4.1 s",
        "Published to solvers|done|0.6 s",
        "Auction|running|Now 99.69 DAI · 1:04 → minimum",
        "Filled by a solver|waiting|",
        "Private balance updated|waiting|",
      ]);
    await expect(panel(page)).toContainText(
      "Closing this doesn’t stop the swap.",
    );
    await expect(
      panel(page).locator(".review-steps + .seal-progress-track"),
    ).toHaveAttribute("aria-valuenow", "40");
    await expect(progress(page).locator(".seal-progress-motion")).toHaveCSS(
      "transition-duration",
      "1s",
    );
    // Both ends of the bar at the full radius: the fill is clipped to its progress, never
    // scaled, as scaling squashed its rounded left end flat.
    const fill = progress(page).locator(".proof-progress-fill");
    await expect(fill).toHaveCSS("transform", "none");
    await expect(fill).toHaveCSS("clip-path", /round 999px/);
    await expect(progress(page)).toHaveCSS("border-radius", "999px");
    await expect(
      page.locator(".swap-ticket-header").getByText("Sepolia", { exact: true }),
    ).toHaveCount(0);
    // Nothing to press while it runs: it keeps going on its own.
    await expect(actions(page)).toHaveCount(0);
    await expectContentFit(page);
    // The relayer's order book lists it.
    await page.evaluate(() => window.__chain.list());
    await expect(step(page, "Published to solvers")).toContainText(
      "In the relayer’s order book · 0.6 s",
    );
    expect(await geometry()).toEqual(initial);
    await shot(page, `published-${name}`);

    // The price falls, and the countdown with it.
    await page.clock.runFor(35_000);
    await expect(step(page, "Auction")).toContainText(
      /Now 99\.\d+ DAI · 29 s → minimum/,
    );
    await expect(progress(page)).toHaveAttribute("aria-valuenow", "50");
    await shot(page, `auction-${name}`);

    // At the minimum: waiting for a solver, until it expires.
    await page.clock.runFor(40_000);
    await expect(step(page, "Auction")).toHaveAttribute("data-state", "done");
    await expect(step(page, "Auction")).toContainText("Reached your minimum");
    await expect(step(page, "Filled by a solver")).toHaveAttribute(
      "data-state",
      "running",
    );
    await expect(step(page, "Filled by a solver")).toContainText(
      "Waiting for a solver · expires in 3:49",
    );
    await expect(progress(page)).toHaveAttribute("aria-valuenow", "60");
    await page.clock.runFor(1_000);
    await expect(step(page, "Filled by a solver")).toContainText(
      "Waiting for a solver · expires in 3:48",
    );
    expect(await geometry()).toEqual(initial);
    await expectContentFit(page);
    await shot(page, `waiting-${name}`);

    // A solver fills it: the adapter's events say so, then the sync reads the fill.
    await page.evaluate(() => window.__chain.fill());
    await page.clock.runFor(4_000);
    await expect(step(page, "Filled by a solver")).toHaveAttribute(
      "data-state",
      "done",
    );
    await page.clock.runFor(4_000);
    await expect(step(page, "Private balance updated")).toHaveAttribute(
      "data-state",
      "done",
    );
    await expect(step(page, "Private balance updated")).toContainText(
      "Received 99.64 DAI",
    );
    await expect(progress(page)).toHaveAttribute("aria-valuenow", "100");
    await expect(dockTitle(page)).toHaveText("Swap filled");
    await expect(statusPanel).toHaveCSS("box-shadow", "none");
    const link = panel(page).locator(".market-swap-transaction a");
    await expect(link).toHaveAttribute(
      "href",
      `https://sepolia.etherscan.io/tx/0x${"ab".repeat(32)}`,
    );
    await expect(link).toHaveText(/0xabababab…abababab/);
    await expect(
      actions(page).getByRole("button", { name: "Done" }),
    ).toBeVisible();
    await expect(panel(page)).not.toContainText("Closing this");
    expect(await geometry()).toEqual(initial);
    await shot(page, `filled-${name}`);
    await expect(statusPanel).toHaveCSS("background-image", "none");
    await expectContentFit(page);
    // Inside the page: nothing runs past the screen's edge.
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
  });

  test(`a swap that expires unfilled: the funds are back, with why, and Try again (${name})`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await open(page);
    const balance = page.locator(".swap-page-ticket").getByText(/Balance:/);
    await expect(balance).toContainText("4,900");
    // Past its expiry, until a sync confirms it.
    await page.clock.runFor(305_000);
    await expect(step(page, "Filled by a solver")).toContainText(
      "Expired · releasing your USDC",
    );
    await expect(dockTitle(page)).toHaveText("Swap in progress");
    // The sync reads it expired: its note is free again.
    await page.evaluate(() => window.__chain.expire());
    await expect(step(page, "Filled by a solver")).toHaveAttribute(
      "data-state",
      "failed",
    );
    await expect(step(page, "Filled by a solver")).toContainText(
      "Not filled before it expired",
    );
    await expect(dockTitle(page)).toHaveText("Swap not filled");
    await expect(progress(page)).toHaveAttribute("aria-valuenow", "60");
    await expect(progress(page).locator(".proof-swimmer")).toHaveCSS(
      "animation-name",
      "none",
    );
    const outcome = panel(page).locator(".market-swap-outcome");
    await expect(outcome).toContainText(
      "Not filled. Your USDC is back in your balance.",
    );
    await expect(outcome).toContainText(
      "No solver filled it at your minimum before it expired.",
    );
    await expect(balance).toContainText("5,000");
    await expectContentFit(page);
    await shot(page, `expired-${name}`);
    // Its buttons, under the terms (the panel scrolls on a phone).
    await actions(page).scrollIntoViewIfNeeded();
    await expect(actions(page)).toBeInViewport();
    await shot(page, `expired-actions-${name}`);
    // Try again: the same trade on the ticket, for a fresh quote.
    await expect(actions(page).getByRole("button")).toHaveText([
      "Try again",
      "Done",
    ]);
    await actions(page).getByRole("button", { name: "Try again" }).click();
    await expect(panel(page)).toHaveCount(0);
    await expect(page.locator(".swap-page-ticket input").first()).toHaveValue(
      "100",
    );
    await expect(
      page.getByRole("button", { name: "Review swap" }),
    ).toBeVisible();
  });
}
