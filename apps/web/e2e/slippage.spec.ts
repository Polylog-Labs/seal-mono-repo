import { openPage } from "./fixtures/account-setup";
import { expect, test, type Locator, type Page } from "./fixtures/test";
import { serveSwapQuotes } from "./swap-quote-fixture";
import ethereum from "../public/preview-config.json" with { type: "json" };
import base from "../public/preview-base-config.json" with { type: "json" };
import { SWAP_QUOTE_DEBOUNCE_MS } from "../src/slippage";
import { id } from "ethers";

const QUOTER_SELECTORS = [
  "quoteExactInputSingle((address,address,uint256,uint24,uint160))",
  "quoteExactOutputSingle((address,address,uint256,uint24,uint160))",
].map((signature) => id(signature).slice(0, 10));

async function finishPendingQuote(page: Page, pending: Locator) {
  // ethers 6 dispatches RPC requests through zero-delay timers even when
  // batching is disabled. Keep that queue moving after the debounce deadline.
  await expect
    .poll(
      async () => {
        await page.clock.runFor(10);
        return pending.count();
      },
      { intervals: [10] },
    )
    .toBe(0);
}

/** Swap has its own page: the ticket quotes, and its review docks beside it. */
async function openSwapTicket(page: Page, url: string) {
  await page.goto(url);
  await openPage(page, "Swap");
  const ticket = page.locator(".swap-page-ticket");
  await expect(ticket).toBeVisible();
  const settingsButton = ticket.getByRole("button", { name: "Swap settings" });
  const settings = page.getByRole("dialog", { name: "Swap settings" });
  const output = ticket.getByLabel("Estimated swap output");
  const review = page.getByRole("dialog", { name: "Review swap" });
  // On phones the review is a modal over the ticket. Close it before editing.
  const editTicket = async () => {
    if (await review.isVisible()) {
      await review
        .getByRole("button", { name: /^(Back|Close dialog)$/ })
        .click();
    }
  };
  return {
    editTicket,
    ticket,
    amount: ticket.getByLabel("Swap amount", { exact: true }),
    output,
    outputPending: output.getByRole("status"),
    reviewButton: ticket.getByRole("button", {
      name: "Review swap",
      exact: true,
    }),
    settings,
    slippage: settings.getByLabel("Custom maximum slippage (%)", {
      exact: true,
    }),
    /** Opens the ticket's settings, where slippage is set. */
    openSettings: async () => {
      await editTicket();
      if (!(await settings.isVisible())) await settingsButton.click();
    },
    review,
    reviewPending: review
      .getByRole("region", { name: "Swap details", exact: true })
      .getByText("Quoting…", { exact: true }),
    confirm: review.getByRole("button", {
      name: "Confirm demo swap",
      exact: true,
    }),
    /** The review's submit button while it waits for its quote. */
    finding: review.getByRole("button", { name: "Finding your quote…" }),
  };
}

for (const network of ["ethereum", "base"]) {
  test(`${network} sandbox automatically quotes after the idle debounce with custom slippage and a proving-time allowance`, async ({
    page,
  }, info) => {
    await serveSwapQuotes(page);
    let quoteCalls = 0;
    page.on("request", (request) => {
      if (
        request.method() === "POST" &&
        [ethereum.rpcUrl, base.rpcUrl].some((url) =>
          request.url().startsWith(url),
        )
      ) {
        const call = request.postDataJSON();
        // Only quoter calls: the page also reads its price oracles.
        if (
          call?.method === "eth_call" &&
          QUOTER_SELECTORS.includes(String(call.params?.[0]?.data).slice(0, 10))
        )
          quoteCalls++;
      }
    });
    const swap = await openSwapTicket(page, `/sandbox?network=${network}`);
    const { amount, output, slippage, review, confirm } = swap;
    await swap.openSettings();
    // USDC into USDT: two dollar stablecoins start at 0.1% (`defaultSlippage`).
    await expect(slippage).toHaveValue("0.1");
    await expect(amount).toHaveAttribute("placeholder", "0");
    await expect(output).toHaveText("0");
    await expect(swap.reviewButton).toBeDisabled();
    // Nothing is reviewed until the ticket asks for it.
    await expect(review).toHaveCount(0);
    await page.clock.install();
    await page.clock.pauseAt(new Date(Date.now() + 1000));
    await amount.fill("10");
    await expect(swap.outputPending).toBeVisible();
    await page.clock.runFor(SWAP_QUOTE_DEBOUNCE_MS - 10);
    expect(quoteCalls).toBe(0);
    // Another edit restarts the idle wait.
    await amount.fill("100");
    await page.clock.runFor(SWAP_QUOTE_DEBOUNCE_MS - 10);
    expect(quoteCalls).toBe(0);
    await page.clock.runFor(10);
    await finishPendingQuote(page, swap.outputPending);
    await expect(output).not.toHaveText(/^(0|—)$/);
    expect(quoteCalls).toBeGreaterThan(0);

    // Custom slippage is set on the ticket; its review quotes with it, also
    // only once the idle wait has passed.
    await swap.openSettings();
    await slippage.fill("0.73");
    await expect(swap.ticket).toContainText("0.73% slippage");
    const ticketCalls = quoteCalls;
    await swap.reviewButton.click();
    await expect(review).toBeVisible();
    await expect(swap.finding).toBeDisabled();
    await page.clock.runFor(SWAP_QUOTE_DEBOUNCE_MS - 10);
    expect(quoteCalls).toBe(ticketCalls);
    await page.clock.runFor(10);
    await finishPendingQuote(page, swap.reviewPending);
    await expect(confirm).toBeEnabled();
    await expect(review).toContainText("Live market quote");
    const details = review.getByRole("region", {
      name: "Swap details",
      exact: true,
    });
    await expect(details).toContainText(/Maximum slippage\s*0\.73%/);
    await expect(details).toContainText("0.25%");
    if (network === "ethereum")
      await expect(review).toContainText("99.011 USDT");
    // The review docks beside the ticket, which stays live.
    await expect(amount).toBeEditable();
    await page.screenshot({ path: info.outputPath(`slippage-${network}.png`) });
    expect(
      await review.evaluate(
        (element) => element.scrollWidth <= element.clientWidth + 1,
      ),
    ).toBe(true);

    // An idle review refreshes its quote after 30 seconds, not before.
    const callsBeforeRefresh = quoteCalls;
    await page.clock.runFor(29_000);
    expect(quoteCalls).toBe(callsBeforeRefresh);
    await page.clock.runFor(1000);
    await expect
      .poll(async () => {
        await page.clock.runFor(10);
        return quoteCalls;
      })
      .toBeGreaterThan(callsBeforeRefresh);
    await expect
      .poll(
        async () => {
          await page.clock.runFor(10);
          return review.locator(".swap-quote-clock").textContent();
        },
        { intervals: [10] },
      )
      .toBe("30s");
    await expect(confirm).toBeEnabled();
    await expect(review.locator(".swap-quote-clock")).toContainText("30s");

    // A new slippage is quoted again when reviewed.
    await swap.openSettings();
    await slippage.fill("1.23");
    await swap.reviewButton.click();
    await expect(swap.reviewPending).toBeVisible();
    await expect(details).toContainText(/Maximum slippage\s*1\.23%/);
    await expect(swap.finding).toBeDisabled();
    await page.clock.runFor(SWAP_QUOTE_DEBOUNCE_MS);
    await finishPendingQuote(page, swap.reviewPending);
    await expect(confirm).toBeEnabled();
    if (network === "ethereum")
      await expect(review).toContainText("98.513 USDT");
    // An invalid slippage cannot be reviewed.
    await swap.openSettings();
    await slippage.fill("100");
    await expect(slippage).toHaveAttribute("aria-invalid", "true");
    await expect(swap.reviewButton).toBeDisabled();
    await swap.settings
      .getByRole("button", { name: "1%", exact: true })
      .click();
    await expect(swap.reviewButton).toBeEnabled();
    await swap.reviewButton.click();
    await page.clock.runFor(SWAP_QUOTE_DEBOUNCE_MS);
    await finishPendingQuote(page, swap.reviewPending);
    await expect(details).toContainText(/Maximum slippage\s*1%/);
    await expect(confirm).toBeEnabled();
    await swap.editTicket();
    await amount.clear();
    await expect(output).toHaveText("0");
    await expect(swap.reviewButton).toBeDisabled();
  });
}

test("sandbox automatically labels its fallback estimate when the RPC is unavailable", async ({
  page,
}) => {
  await serveSwapQuotes(page, true);
  const swap = await openSwapTicket(page, "/sandbox");
  await swap.amount.fill("100");
  await expect(swap.output).toHaveText("99.49");
  await swap.reviewButton.click();
  await expect(swap.review).toContainText("Demo estimate · Example prices");
  await expect(swap.review).toContainText("Example price impact");
  await expect(swap.confirm).toBeEnabled();
});

test("sandbox falls back eight seconds after its automatic request and re-quotes on edits", async ({
  page,
}) => {
  await page.route("https://ethereum-rpc.publicnode.com/**", () => {});
  const swap = await openSwapTicket(page, "/sandbox?network=ethereum");
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  await swap.amount.fill("100");
  await swap.openSettings();
  await swap.slippage.fill("0.73");
  await swap.reviewButton.click();
  await expect(swap.review).toBeVisible();
  // The automatic requests (and their eight-second fallback deadline) start
  // once the idle debounce elapses.
  await page.clock.runFor(SWAP_QUOTE_DEBOUNCE_MS);
  await page.clock.fastForward(7999);
  // The mobile review covers the ticket. Its pending quote still exists in the document.
  await expect(
    swap.output.getByRole("status", { includeHidden: true }),
  ).toBeAttached();
  await expect(swap.reviewPending).toBeVisible();
  await expect(swap.finding).toBeDisabled();
  await page.clock.runFor(1);
  await expect(swap.confirm).toBeEnabled();
  await expect(swap.output).toHaveText("99.49");
  await expect(swap.review).toContainText("98.763 USDT");
  await expect(swap.review).toContainText(
    "Live quote unavailable. Using example prices",
  );
  await swap.openSettings();
  await swap.slippage.fill("1");
  await swap.reviewButton.click();
  await expect(swap.reviewPending).toBeVisible();
  await swap.editTicket();
  await swap.amount.fill("101");
  await expect(swap.outputPending).toBeVisible();
});

for (const [network, config] of [
  ["ethereum", ethereum],
  ["base", base],
] as const) {
  for (const source of config.tokens) {
    test(`${network} sandbox automatically quotes funded ${source.symbol} against every other asset`, async ({
      page,
    }) => {
      await serveSwapQuotes(page);
      const swap = await openSwapTicket(page, `/sandbox?network=${network}`);
      // Give the sandbox the source asset so every route is exercised.
      await page.evaluate((symbol) => {
        const key = Object.keys(localStorage).find((key) =>
          key.startsWith("seal:demo-account:v3:"),
        )!;
        const snapshot = JSON.parse(localStorage.getItem(key)!);
        snapshot.account.balances[symbol] = snapshot.account.wallet[symbol];
        localStorage.setItem(key, JSON.stringify(snapshot));
      }, source.symbol);
      await page.reload();
      // Received assets plainly: the ticket then says whether its quote is
      // live ("Estimated output") or the example fallback ("Demo estimate").
      await swap.openSettings();
      await swap.settings
        .getByRole("switch", { name: /^Earn yield on received assets/ })
        .uncheck();
      await page.keyboard.press("Escape");
      await page.clock.install();
      await page.clock.pauseAt(new Date(Date.now() + 1000));
      for (const destination of config.tokens) {
        if (source.symbol === destination.symbol) continue;
        await test.step(`${source.symbol} to ${destination.symbol}`, async () => {
          await swap.ticket.getByLabel("Swap from", { exact: true }).click();
          await page
            .getByRole("option", { name: new RegExp(`^${source.symbol}\\b`) })
            .click();
          await swap.ticket.getByLabel("Swap to", { exact: true }).click();
          await page
            .getByRole("option", {
              name: new RegExp(`^${destination.symbol}\\b`),
            })
            .click();
          await swap.amount.fill("1");
          await expect(swap.outputPending).toBeVisible();
          await page.clock.runFor(SWAP_QUOTE_DEBOUNCE_MS);
          await finishPendingQuote(page, swap.outputPending);
          await expect(swap.outputPending).toHaveCount(0);
          await expect(swap.output).not.toHaveText(/^(0|—)$/);
          await expect(swap.ticket).toContainText("Estimated output");
          await expect(swap.ticket).not.toContainText("Demo estimate");
        });
      }
    });
  }
}
