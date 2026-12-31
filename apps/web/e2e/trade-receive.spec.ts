import { expect, test, type Locator, type Page } from "./fixtures/test";
import { AbiCoder, formatUnits, id } from "ethers";
import {
  browserWallet,
  closeButton,
  connectOnShield,
  fundedAccount,
  reviewWaits,
} from "./fixtures/phone-reviews";
import {
  lockedAccount,
  openPage,
  unlockAccount,
} from "./fixtures/account-setup";
import { FIXTURE_PASSWORD } from "./fixtures/account-access";
import { layerPoolRpc } from "./fixtures/seal-pool";

/**
 * What a trade gives, before it is placed, is what lands in the balance after every fee: the Swap
 * ticket's Buy amount and its "You receive at least" line, the Private quotes ticket's amount,
 * and the review's terms, which show the arithmetic (what the trade pays, each fee and the token
 * it is charged in) and then, in bold, what you receive. In the real app (phone-reviews.ts's
 * funded account: 25 USDC, a relayer quoting every operation, a maker paying 1.0005 USDT a USDC,
 * a test market quoting 1:1 less 0.1%), with the intent adapter's fee at 0.05%, gas at 0.001
 * gwei and ETH at $3,000, at a desktop's width and a phone's.
 *
 * 10 USDC → USDT, as the app computes it:
 * - Swap: the market pays 9.99 USDT. The solver's fill budget (INTENT_FILL_GAS) costs gas at 0.001 gwei.
 *   The solver keeps 5 bps on the opening amount. The floor is the quote less 0.1% slippage (the
 *   default between two dollar stablecoins), less the same gas and fee. The swap holds its note
 *   whole and the relayer takes nothing: the solver's fill commits the pool's root inline.
 * - Private quotes: the relayer's desk pays 10.005 USDT, its 10.01 USDT market quote less the
 *   network cost and spread it reports, and the taker pays no relay fee: you receive exactly
 *   10.005 USDT.
 * - Limit at 9.9 USDT: a fill credits exactly 9.9 USDT; the relayer splits the 25 USDC note first,
 *   for the 0.25 USDC its transfer quote asks, in USDC.
 */
// Work in USDT's six-decimal units. ETH is $3,000 and each gas unit costs 10^6 wei.
// The solver's gas budget for one fill, as the app prices it (INTENT_FILL_GAS).
const gasUnits = (6_250_000n * 3000n) / 1_000_000n;
const quotedUnits = 9_990_000n;
const netUnits = ((quotedUnits - gasUnits) * 10_000n) / 10_005n;
const leastUnits =
  (((quotedUnits * 9_990n) / 10_000n - gasUnits) * 10_000n) / 10_005n;
/** USDT units as the app shows a dollar stablecoin: three places, rounded as the row means. */
const shown = (units: bigint, rounding: "down" | "up" | "nearest") => {
  const rest = units % 1000n;
  const up =
    rest > 0n &&
    (rounding === "up" || (rounding === "nearest" && rest >= 500n));
  return formatUnits(units / 1000n + (up ? 1n : 0n), 3).replace(/\.0$/, "");
};
// What lands to the nearest, fees up, the minimum down; the exact fee in its tooltip.
const expectedSwap = shown(netUnits, "nearest");
const protocolFeeUnits = quotedUnits - gasUnits - netUnits;
const protocolFee = shown(protocolFeeUnits, "up");
const exactProtocolFee = formatUnits(protocolFeeUnits, 6);
const leastSwap = shown(leastUnits, "down");
const coder = AbiCoder.defaultAbiCoder();
const selector = (signature: string) => id(signature).slice(0, 10);
const VIEWPORTS = [
  ["desktop", { width: 1280, height: 1000 }],
  ["phone", { width: 390, height: 844 }],
] as const;
const shots = process.env.SEAL_TRADE_RECEIVE_SHOTS;

/** The funded account, with ETH priced, gas at 0.001 gwei and the intent fee at 0.05%. */
async function account(page: Page) {
  test.setTimeout(240_000);
  await fundedAccount(page);
  // Later routes answer first: these sit in front of the fixture's.
  await page.route("**/api/market?kind=prices", (route) =>
    route.fulfill({
      json: {
        quotes: Object.fromEntries(
          [
            ["USDC", 1],
            ["USDT", 1],
            ["WETH", 3000],
          ].map(([symbol, usd]) => [symbol, { usd, updatedAt: Date.now() }]),
        ),
      },
    }),
  );
  layerPoolRpc(page, (q) => {
    const answer = (result: string) => ({ jsonrpc: "2.0", id: q.id, result });
    if (q.method === "eth_gasPrice") return answer("0xf4240");
    const data: string =
      q.method === "eth_call" ? (q.params[0]?.data ?? "") : "";
    if (data.startsWith(selector("feeBps()")))
      return answer(coder.encode(["uint256"], [5n]));
    return undefined;
  });
  // Prices from SEAL's feed (Binance stays unreachable): the on-chain oracles aren't served here.
  await page.evaluate(() =>
    localStorage.setItem("seal:price-source:v1", "binance"),
  );
  // A reload keeps the account open, unless it locked meanwhile.
  await page.reload();
  const balance = page.getByTestId("private-balance");
  const unlock = lockedAccount(page);
  await expect(balance.or(unlock).first()).toBeVisible({ timeout: 60_000 });
  if (!(await balance.isVisible())) await unlockAccount(page, FIXTURE_PASSWORD);
  await expect(balance).toHaveText(/^\$25\.00/);
  await openPage(page, "Swap");
}

async function ticketFor(page: Page, tab: string, amount: string) {
  const ticket = page.locator(".swap-page-ticket");
  await ticket.getByRole("button", { name: tab, exact: true }).click();
  await ticket.getByLabel("Swap amount", { exact: true }).fill(amount);
  return ticket;
}

test("a 100 USDC market preview exceeds the balance without enabling a trade", async ({
  page,
}) => {
  await account(page);
  const ticket = await ticketFor(page, "Swap", "100");
  const blocked = ticket.getByRole("button", {
    name: "Insufficient USDC balance",
  });
  const output = ticket.getByLabel("Estimated swap output");
  await expect(blocked).toBeDisabled();
  await expect(ticket).toContainText("Market quote for 100 USDC");
  await expect(output).toHaveText(/^99\./);
  await ticket.getByRole("button", { name: "Refresh quote" }).click();
  await expect(output).toHaveText(/^99\./);
  await expect(blocked).toBeDisabled();
  await ticket.getByLabel("Swap amount", { exact: true }).fill("10");
  await expect(output).toHaveText(expectedSwap);
  await expect(
    ticket.getByRole("button", { name: "Review swap" }),
  ).toBeEnabled();
});

test("the wallet lets the relayer decide whether to accept a sub-dollar swap or limit order", async ({
  page,
}) => {
  await browserWallet(page.context());
  await account(page);
  await connectOnShield(page);
  await openPage(page, "Swap");
  const ticket = await ticketFor(page, "Swap", "0.5");
  await expect(
    ticket.getByRole("button", { name: "Review swap" }),
  ).toBeEnabled();
  // Gas for this fixture costs 0.01875 USDT, more than the next quote returns.
  await ticket.getByLabel("Swap amount", { exact: true }).fill("0.01");
  await expect(ticket.getByRole("alert")).toContainText(
    "This quote doesn’t cover gas and fees.",
  );
  await expect(
    ticket.getByRole("button", { name: "Review swap" }),
  ).toBeDisabled();
  await ticketFor(page, "Limit", "0.5");
  await ticket.getByLabel("Buy amount (minimum receive)").fill("0.49");
  await expect(
    ticket.getByRole("button", { name: "Review limit order" }),
  ).toBeEnabled();
});

/** The review's terms as "label value" lines, and the rows set in bold (label and value). */
async function terms(review: Locator) {
  const summary = review.getByRole("complementary", {
    name: "Transaction review",
  });
  await expect(summary.locator(".swap-detail").first()).toBeVisible();
  // The review opens at once; its terms are read once nothing in it is still pending.
  await expect(reviewWaits(review)).toHaveCount(0, { timeout: 60_000 });
  const rows = await summary
    .locator(".swap-detail")
    .evaluateAll((items) =>
      items.map((row) =>
        [row.querySelector("dt"), row.querySelector("dd")]
          .map((cell) => cell?.textContent?.trim())
          .join(" "),
      ),
    );
  const bold = await summary
    .locator(".swap-detail")
    .evaluateAll((items) =>
      items
        .filter((row) =>
          [row.querySelector("dt"), row.querySelector("dd")].every(
            (cell) => cell && Number(getComputedStyle(cell).fontWeight) >= 700,
          ),
        )
        .map((row) => row.querySelector("dt")?.textContent?.trim()),
    );
  return { rows, bold };
}

const shot = async (page: Page, name: string) => {
  if (!shots) return;
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.screenshot({
      path: `${shots}/${name}-${scheme}.png`,
      animations: "disabled",
    });
  }
  await page.emulateMedia({ colorScheme: null });
};

for (const [name, viewport] of VIEWPORTS) {
  test(`a swap shows what lands after every fee: expected on the ticket, at least in the review (${name})`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await account(page);
    const ticket = await ticketFor(page, "Swap", "10");
    // The Buy amount is the expected amount after the solver's gas and the protocol fee, not the
    // market's 9.99 USDT.
    await expect(ticket.getByLabel("Estimated swap output")).toHaveText(
      expectedSwap,
    );
    await expect(ticket.locator(".swap-usd")).toHaveText([
      "≈ $10.00",
      "≈ $9.97 (-0.34%)",
    ]);
    await expect(ticket.locator(".swap-output-note")).toHaveText(
      // Received assets earn yield on Aave by default.
      "Expected after fees · earns yield",
    );
    // The arithmetic, top to bottom: what the market pays for the sale, each fee in its token,
    // where the swap opens after them, then the least it receives at the pair's 0.1% default.
    await expect
      .poll(() =>
        ticket
          .locator(".swap-breakdown .swap-detail")
          .evaluateAll((items) =>
            items.map((row) =>
              [row.querySelector("dt"), row.querySelector("dd")]
                .map((cell) => cell?.textContent?.trim())
                .join(" "),
            ),
          ),
      )
      .toEqual([
        "Market quote for 10 USDC 9.99 USDT",
        `Protocol fee −${protocolFee} USDT`,
        `Expected ${expectedSwap} USDT`,
      ]);
    await expect(ticket.locator(".swap-receive-least")).toHaveText(
      `You receive at least ${leastSwap} USDT after fees, at 0.1% max slippage`,
    );
    // The quote clock sits right beside the settings, both at the header's end.
    const header = ticket.locator(".swap-ticket-header");
    const clock = header.locator(".swap-quote-clock");
    const settings = header.getByRole("button", { name: "Swap settings" });
    await expect(clock).toBeVisible();
    const [box, clockBox, settingsBox] = await Promise.all(
      [header, clock, settings].map((part) =>
        part.evaluate((node) => {
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return {
            left: rect.left,
            right: rect.right - parseFloat(style.paddingRight),
            top: rect.top,
            bottom: rect.bottom,
          };
        }),
      ),
    );
    expect(settingsBox.left - clockBox.right).toBeLessThanOrEqual(8);
    expect(settingsBox.left - clockBox.right).toBeGreaterThanOrEqual(0);
    expect(box.right - settingsBox.right).toBeLessThanOrEqual(12);
    // On one row: the clock and the settings share a line.
    expect(
      Math.abs(
        (clockBox.top + clockBox.bottom) / 2 -
          (settingsBox.top + settingsBox.bottom) / 2,
      ),
    ).toBeLessThanOrEqual(2);
    await shot(page, `swap-ticket-${name}`);
    await ticket.getByRole("button", { name: "Review swap" }).click();
    const review = page.getByRole("dialog", { name: "Review swap" });
    const { rows, bold } = await terms(review);
    await expect(review.locator(".review-trade-leg small")).toHaveText([
      "≈ $10.00",
      "≈ $9.96 (-0.44%)",
    ]);
    // A swap of a whole note pays the relayer nothing.
    expect(rows.slice(0, 5)).toEqual([
      "Market quote 9.99 USDT",
      `Protocol fee −${protocolFee} USDT`,
      `Expected ${expectedSwap} USDT`,
      `You receive at least ${leastSwap} USDT`,
      `Auction ${expectedSwap} → ${leastSwap} USDT over 60 s`,
    ]);
    expect(rows.some((row) => row.startsWith("Network gas"))).toBe(false);
    expect(bold).toEqual(["You receive at least"]);
    // The fee says the token it is charged in.
    const feeTitle = await review
      .locator(".swap-detail", { hasText: "Protocol fee" })
      .locator("dd")
      .getAttribute("title");
    expect(feeTitle).toContain(`${exactProtocolFee} USDT, charged in USDT. `);
    await shot(page, `swap-review-${name}`);
  });

  test(`a private quote shows exactly what lands, after the maker's own costs (${name})`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await account(page);
    const ticket = await ticketFor(page, "Private quotes", "10");
    await ticket.getByRole("button", { name: "Get best quote" }).click();
    // The best quote within max slippage opens for review by itself.
    const review = page.getByRole("dialog", { name: "Review trade" });
    const { rows, bold } = await terms(review);
    expect(rows.slice(0, 4)).toEqual([
      "Market quote 10.01 USDT",
      "Network cost −0.002 USDT",
      "Spread −0.003 USDT",
      "You receive exactly 10.005 USDT",
    ]);
    expect(bold).toEqual(["You receive exactly"]);
    await shot(page, `rfq-review-${name}`);
    // Return to the same quote and amount.
    await expect(ticket).toBeHidden();
    await closeButton(review).click();
    await expect(review).toHaveCount(0);
    await expect(ticket.getByLabel("Estimated swap output")).toHaveText(
      "10.005",
    );
    await expect(ticket.locator(".swap-output-note")).toHaveText(
      "Exact, after fees · maker quote",
    );
    // The picked quote in the list: what lands, and the fee beside it.
    const picked = ticket.locator(".dark-pool-quotes li.is-picked");
    await expect(picked).toContainText("10.005 USDT");
    await expect(picked).toContainText(
      "Network cost 0.002 USDT · Spread 0.003 USDT",
    );
    await shot(page, `rfq-ticket-${name}`);
  });

  test(`a limit order receives exactly its amount; a split's relay fee is charged in the sold token (${name})`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    // A split needs the fixture wallet to commit the fresh root.
    await browserWallet(page.context());
    await account(page);
    await connectOnShield(page);
    await openPage(page, "Swap");
    const ticket = await ticketFor(page, "Limit", "10");
    await ticket.getByLabel("Buy amount (minimum receive)").fill("9.9");
    await expect(ticket.locator(".swap-output-note")).toHaveText(
      "Exact, after fees · earns yield",
    );
    await ticket.getByRole("button", { name: "Review limit order" }).click();
    const review = page.getByRole("dialog", { name: "Review limit order" });
    const { rows, bold } = await terms(review);
    expect(rows.slice(0, 3)).toEqual([
      "At your limit 9.9 USDT",
      "Fee 0.25 USDC · on top of your sale",
      "You receive exactly 9.9 USDT",
    ]);
    expect(bold).toEqual(["You receive exactly"]);
    expect(rows.at(-1)).toBe("Network gas Paid by the relayer and the solver");
    await shot(page, `limit-review-${name}`);
    // Holding the whole note instead pays the relayer nothing: the funding wallet commits the
    // root its notes need before the order is placed.
    await review
      .getByRole("group", { name: "How to place it" })
      .getByRole("radio", { name: /^Hold the whole/ })
      .check();
    const held = await terms(review);
    expect(held.rows.some((row) => row.includes("0.25 USDC"))).toBe(false);
    await expect(review).not.toContainText(/within \d+ min/);
  });
}
