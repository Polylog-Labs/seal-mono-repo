import { expect, test, type Locator, type Page } from "./fixtures/test";
import { fundedAccount } from "./fixtures/phone-reviews";
import { openPage } from "./fixtures/account-setup";

/**
 * A limit order's review and proof beside the Swap page's ticket, with the order book open and an
 * open order in the table under it, at every width from a laptop beside a wallet's side panel to
 * a wide desktop. The panel never covers the orders, nothing of the page paints over it, its
 * actions stay in reach, and the proof shows one progress indicator. Once the panel ran down past
 * the ticket over the orders from 1021 to 1240 px, and their disabled Refresh and Cancel showed
 * through it; from 1241 px to about 1400 px the ticket was squeezed until its own buttons ran
 * under the panel; and the proof showed a spinner in a status box above its bar.
 *
 * The account and its relayer are phone-reviews.ts's; the proof never starts: its worker's script
 * never loads, so it waits at its start for as long as the test looks.
 */
const WIDTHS = [1440, 1250, 1241, 1100, 1021, 1000, 820];
const HEIGHT = 1000;
/** With SEAL_DOCK_SHOTS=<dir>: each width as shown; with SEAL_DOCK_DARK=1, in the dark theme. */
const shots = process.env.SEAL_DOCK_SHOTS;
if (process.env.SEAL_DOCK_DARK) test.use({ colorScheme: "dark" });

/** The funded account's Swap page on Limit, 10 of its 25 USDC for at least 9.9 USDT. */
async function limitTicket(page: Page, book: boolean) {
  await page.setViewportSize({ width: 1100, height: HEIGHT });
  // The proof waits at its start: its worker's script never loads.
  await page.route("**/prover/*/stark-prover.js", () => {});
  await fundedAccount(page, { openOrder: true });
  await openPage(page, "Swap");
  const ticket = page.locator(".swap-page-ticket");
  await ticket.getByRole("button", { name: "Limit", exact: true }).click();
  await ticket.getByLabel("Swap amount", { exact: true }).fill("10");
  await ticket.getByLabel("Buy amount (minimum receive)").fill("9.9");
  const toggle = ticket.getByRole("button", { name: /^Order book and orders/ });
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  const depth = page.getByRole("complementary", { name: "Order book" });
  await expect(depth).toBeVisible();
  if (!book) {
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(depth).toHaveCount(0);
  } else {
    const orders = page.getByRole("region", { name: "Your limit orders" });
    await expect(
      orders.getByRole("tab", { name: "Open orders (1)" }),
    ).toBeVisible();
    await expect(orders.getByRole("button", { name: "Cancel" })).toBeVisible();
    await expect(orders.getByRole("button", { name: "Refresh" })).toBeVisible();
  }
  await ticket.getByRole("button", { name: "Review limit order" }).click();
  return ticket;
}

/**
 * Where the panel stands among the page: how much of it the orders table's box overlaps, while
 * the table is shown; what other than the panel sits at its points in view (every 12 px, the
 * rounded corners aside), at its top and at its end; and how many progress indicators it shows.
 */
async function survey(panel: Locator) {
  const seen = { overlap: 0, strays: [] as string[], indicators: 0 };
  for (const end of ["start", "end"] as const) {
    const at = await panel.evaluate((dialog, end) => {
      dialog.scrollIntoView({ block: end, behavior: "instant" });
      const box = dialog.getBoundingClientRect();
      const orders = document.querySelector(".swap-page-orders .orders-panel");
      let overlap = 0;
      if (orders?.checkVisibility({ visibilityProperty: true })) {
        const other = orders.getBoundingClientRect();
        const width =
          Math.min(box.right, other.right) - Math.max(box.left, other.left);
        const height =
          Math.min(box.bottom, other.bottom) - Math.max(box.top, other.top);
        if (width > 0.5 && height > 0.5) overlap = Math.round(width * height);
      }
      const header = document.querySelector(".app-shell .topbar");
      const top = Math.max(
        box.top,
        header?.getBoundingClientRect().bottom ?? 0,
      );
      const bottom = Math.min(box.bottom, innerHeight);
      const corner = 28;
      const strays = new Set<string>();
      for (let y = top + 6; y < bottom - 6; y += 12)
        for (let x = box.left + 6; x < box.right - 6; x += 12) {
          const nearX = x - box.left < corner || box.right - x < corner;
          const nearY = y - box.top < corner || box.bottom - y < corner;
          if (nearX && nearY) continue;
          const hit = document.elementFromPoint(x, y);
          if (hit && !dialog.contains(hit))
            strays.add(
              `${hit.tagName.toLowerCase()}.${[...hit.classList].join(".")} "${(hit.textContent ?? "").trim().slice(0, 24)}"`,
            );
        }
      const indicators = new Set(
        dialog.querySelectorAll('[role="progressbar"], .spin, .seal-loader'),
      ).size;
      return { overlap, strays: [...strays], indicators };
    }, end);
    seen.overlap = Math.max(seen.overlap, at.overlap);
    seen.strays.push(...at.strays.filter((s) => !seen.strays.includes(s)));
    seen.indicators = at.indicators;
  }
  return seen;
}

/**
 * A pointer reaches `button` once it is scrolled to: on screen, below the header, nothing over its
 * centre.
 */
async function inReach(button: Locator, where: string) {
  await expect(button, where).toBeVisible();
  const spot = await button.evaluate((element) => {
    element.scrollIntoView({ block: "center", behavior: "instant" });
    const box = element.getBoundingClientRect();
    const hit = document.elementFromPoint(
      box.left + box.width / 2,
      box.top + box.height / 2,
    );
    const header = document.querySelector(".app-shell .topbar");
    return {
      top: box.top,
      bottom: box.bottom,
      ceiling: header?.getBoundingClientRect().bottom ?? 0,
      onTop: !!hit && element.contains(hit),
    };
  });
  expect
    .soft(spot.top, `${where}: below the header`)
    .toBeGreaterThanOrEqual(spot.ceiling);
  expect.soft(spot.bottom, `${where}: on screen`).toBeLessThanOrEqual(HEIGHT);
  expect.soft(spot.onTop, `${where}: nothing covers it`).toBe(true);
}

/** At each width: the panel clear of the page, the page clear of it, its action in reach. */
async function checkWidths(
  page: Page,
  ticket: Locator,
  title: string,
  action: string,
  stage: string,
  proving: boolean,
) {
  const panel = page.getByRole("dialog", { name: title });
  for (const width of WIDTHS) {
    const where = `${stage} at ${width} px`;
    await page.setViewportSize({ width, height: HEIGHT });
    await expect(panel).toBeVisible();
    // A resize reflows the page and the panel's height over a frame or two: measure once it has
    // settled. A real overlap still fails, after the wait.
    await expect
      .poll(async () => {
        const { overlap, strays } = await survey(panel);
        return { overlap, strays };
      })
      .toEqual({ overlap: 0, strays: [] })
      .catch(() => {});
    const seen = await survey(panel);
    expect.soft(seen.overlap, `${where}: the panel covers the orders`).toBe(0);
    expect.soft(seen.strays, `${where}: drawn over the panel`).toEqual([]);
    if (proving)
      expect
        .soft(seen.indicators, `${where}: proof progress indicators`)
        .toBe(1);
    await inReach(
      panel.getByRole("button", { name: action, exact: true }),
      `${where}: ${action}`,
    );
    // Beside the panel, the ticket's own buttons are still its own.
    if (width > 1020)
      for (const control of [
        ticket.getByRole("button", { name: "Swap settings" }),
        ticket.getByRole("button", { name: /^Order book and orders/ }),
      ])
        await inReach(
          control,
          `${where}: the ticket's ${await control.getAttribute("aria-label")}`,
        );
    if (shots)
      await page.screenshot({
        path: `${shots}/${stage.replaceAll(" ", "-")}-${width}.png`,
        fullPage: true,
      });
  }
  await page.setViewportSize({ width: 1100, height: HEIGHT });
}

for (const book of [true, false])
  test(`a limit order's review and proof sit clear of the page at every width (order book ${book ? "open" : "closed"})`, async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const ticket = await limitTicket(page, book);
    const stage = `${book ? "book" : "no-book"}`;
    await expect(
      page.getByRole("dialog", { name: "Review limit order" }),
    ).toBeVisible({ timeout: 60_000 });
    // A review has no Cancel: its ✕ closes it.
    await expect(
      page
        .getByRole("dialog", { name: "Review limit order" })
        .getByRole("button", { name: /^(Cancel|Edit details)$/ }),
    ).toHaveCount(0);
    await checkWidths(
      page,
      ticket,
      "Review limit order",
      "Close dialog",
      `${stage} review`,
      false,
    );
    // No gas wallet. A relayer could split the note but cannot commit its
    // new root, so only the reviewed whole-note path can reach the proof.
    const review = page.getByRole("dialog", { name: "Review limit order" });
    await expect(review.getByRole("radio")).toHaveCount(0);
    await expect(review).toContainText("This limit order holds 25 USDC");
    await expect(review).toContainText("Still spendable");
    await expect(ticket).not.toContainText("2 private proofs");
    await ticket.getByRole("button", { name: "Place limit order" }).click();
    const placing = page.getByRole("dialog", { name: "Placing limit order" });
    await expect(
      placing.getByRole("progressbar", { name: "Estimated proof progress" }),
    ).toBeVisible({ timeout: 60_000 });
    await expect
      .soft(placing.locator(".proof-progress-timing"))
      .toContainText(/^Elapsed: \d+\.\d s$/);
    await checkWidths(
      page,
      ticket,
      "Placing limit order",
      "Cancel proof generation",
      `${stage} proving`,
      true,
    );
  });
