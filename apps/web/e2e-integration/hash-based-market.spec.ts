import { expect, test } from "@playwright/test";
import { Contract, EventLog, id } from "ethers";
import { marketClient } from "@seal-pool/sdk/stark";
import {
  closeReceipt,
  confirmAndFinish,
  openFundedAccount,
  overviewBalance,
  refreshUntil,
  walletDeposit,
} from "./fixtures/app";
import { environment, forkAddress, listed, rpc } from "./fixtures/environment";
import { openSwap } from "./fixtures/swap";

test("a hash-based limit order appears in the book and a market swap credits the bought token", async ({
  page,
  context,
}) => {
  await openFundedAccount(page, context, {
    eth: "5",
    tokens: { USDC: "6000" },
  });
  await walletDeposit(page, "USDC", "2000");
  await walletDeposit(page, "USDC", "2000");
  const book = marketClient({ url: environment.relayerUrl });
  const before = new Set((await book.book()).intents.map((row) => row.id));
  const limit = await openSwap(page, "Limit", "USDC", "WETH");
  await limit.getByRole("textbox", { name: "Swap amount" }).fill("2000");
  await limit
    .getByRole("textbox", { name: "Buy amount (minimum receive)" })
    .fill("100");
  await limit.getByRole("button", { name: "Review limit order" }).click();
  await confirmAndFinish(
    page,
    "Review limit order",
    /^(Place limit order|Publish limit order)$/,
    "Limit order published",
  );
  await expect
    .poll(
      async () =>
        (await book.book()).intents.filter(
          (row) =>
            !before.has(row.id) &&
            BigInt(row.intent.terms.sellShares) === 2_000_000_000n,
        ).length,
      { timeout: 30_000 },
    )
    .toBeGreaterThan(0);
  await closeReceipt(page);

  const swap = await openSwap(page, "Swap", "USDC", "WETH");
  const fromBlock = await rpc.getBlockNumber();
  const amount = swap.getByRole("textbox", { name: "Swap amount" });
  // The limit order holds half the deposits. Any size can be priced, only 2,000 can be sold.
  await amount.fill("2000.000001");
  await expect(
    swap.getByRole("button", { name: /Insufficient USDC/ }),
  ).toBeDisabled();
  await expect(swap.getByLabel("Estimated swap output")).toHaveText(/[1-9]/, {
    timeout: 90_000,
  });
  await expect(
    swap.getByRole("button", { name: "Refresh quote" }),
  ).toBeEnabled();
  await expect(
    swap.getByRole("button", { name: /Insufficient USDC/ }),
  ).toBeDisabled();
  await amount.fill("2000");
  await expect(
    swap.getByRole("status", { name: "Estimated swap output" }),
  ).toHaveText(/^\d[\d,]*\.\d*[1-9]/, { timeout: 90_000 });
  await swap.getByRole("button", { name: "Review swap" }).click();
  await confirmAndFinish(
    page,
    "Review swap",
    /^(Submit swap|Confirm swap|Place swap|Place swap order)$/,
    "Swap filled",
    300_000,
    page.getByText(/Received [\d,.]+ (USDC|WETH)/).first(),
  );
  const adapter = new Contract(
    forkAddress("intentAdapter"),
    [
      "event IntentFilled(bytes32 indexed id,address indexed solver,uint256 sellPosition,uint256 buyPosition,uint256 sellAmount,uint256 credit,uint256 fee,uint256 shares,bytes32 commitment)",
    ],
    rpc,
  );
  await expect
    .poll(
      async () =>
        (
          await adapter.queryFilter(
            adapter.filters.IntentFilled(null, environment.routeSolver),
            fromBlock,
          )
        ).length,
      { timeout: 180_000 },
    )
    .toBeGreaterThan(0);
  await refreshUntil(page, /WETH/);
});

test("a native ETH deposit stays in ETH and swaps to USDC through Uniswap V3", async ({
  page,
  context,
}) => {
  const { problems } = await openFundedAccount(page, context, { eth: "12" });
  await walletDeposit(page, "ETH", "10", "aave");
  const balances = await overviewBalance(page, "ETH");
  await expect(balances.getByTestId("asset-ETH")).toContainText(
    /10(?:\.0\d*)? ETH/,
  );
  await expect(balances.getByTestId("asset-USDC")).toHaveCount(0);
  const swap = await openSwap(page, "Swap", "ETH", "USDC");
  const fromBlock = await rpc.getBlockNumber();
  await swap.getByRole("textbox", { name: "Swap amount" }).fill("1");
  await expect(
    swap.getByRole("status", { name: "Estimated swap output" }),
  ).toHaveText(/^\d[\d,.]*[1-9]/, { timeout: 90_000 });
  await swap.getByRole("button", { name: "Review swap" }).click();
  await page.evaluate(() => {
    let firstBar: Element | null = null;
    let firstStep: string | null = null;
    const observer = new MutationObserver(() => {
      const bar = document.querySelector(
        ".market-swap-status .review-steps + .seal-progress-track",
      );
      if (!bar) return;
      firstBar ??= bar;
      firstStep ??= bar.getAttribute("aria-valuetext");
      bar.setAttribute("data-first-step", firstStep ?? "");
      bar.setAttribute("data-same-bar", String(bar === firstBar));
    });
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["aria-valuetext"],
    });
  });
  await confirmAndFinish(
    page,
    "Review swap",
    /^(Submit swap|Confirm swap|Place swap|Place swap order)$/,
    "Swap filled",
    300_000,
    page.getByText(/Received [\d,.]+ (USDC|WETH)/).first(),
  );
  await expect(page.getByText(/Received [\d,.]+ USDC/).first()).toBeVisible();
  const progress = page.locator(".market-swap-status .seal-progress-track");
  // One bar from Submit to the balance: it starts on the proof step, which reads "Generating
  // proof" while it runs.
  await expect(progress).toHaveAttribute("data-first-step", "Generating proof");
  await expect(progress).toHaveAttribute("data-same-bar", "true");
  await expect(progress).toHaveAttribute("aria-valuenow", "100");
  const adapter = new Contract(
    forkAddress("intentAdapter"),
    [
      "event IntentFilled(bytes32 indexed id,address indexed solver,uint256 sellPosition,uint256 buyPosition,uint256 sellAmount,uint256 credit,uint256 fee,uint256 shares,bytes32 commitment)",
    ],
    rpc,
  );
  const events = await adapter.queryFilter(
    adapter.filters.IntentFilled(null, environment.routeSolver),
    fromBlock,
  );
  const fill = events.find(
    (event) =>
      event instanceof EventLog &&
      event.args.sellPosition === 1n << 160n &&
      (event.args.buyPosition & ((1n << 160n) - 1n)) ===
        BigInt(listed("USDC").token),
  );
  expect(fill).toBeDefined();
  const receipt = await fill!.getTransactionReceipt();
  expect(
    receipt.logs.some(
      (log) =>
        log.topics[0] ===
        id("Swap(address,address,int256,int256,uint160,uint128,int24)"),
    ),
  ).toBe(true);
  await refreshUntil(page, /USDC/);
  await expect(balances.getByTestId("asset-USDC")).toContainText(/\$[1-9]/);

  // A visitor sees real public events with no wallet or private account.
  const visitor = await page
    .context()
    .browser()!
    .newPage({ baseURL: environment.url });
  try {
    // The first visit opens signup. Status exposes public navigation without an account.
    await visitor.goto("/?page=status");
    await visitor
      .getByRole("navigation", { name: "Main navigation" })
      .getByRole("button", { name: "Activity", exact: true })
      .click();
    const filters = visitor.getByRole("group", {
      name: "Pool activity filter",
    });
    const rows = visitor.locator(".activity-row");
    await filters.getByRole("button", { name: /Deposits/ }).click();
    await expect(
      rows.filter({ hasText: /10(?:\.0\d*)? ETH/ }).first(),
    ).toBeVisible();
    await filters.getByRole("button", { name: /Private actions/ }).click();
    const privateAction = rows.first();
    await expect(privateAction).toContainText("Hidden");
    await expect(privateAction).not.toHaveRole("button");
    await expect(privateAction.locator(".activity-chevron svg")).toHaveCount(0);
    await privateAction.click();
    await expect(
      visitor.locator(".activity-row-details:not([hidden])"),
    ).toHaveCount(0);
  } finally {
    await visitor.close();
  }
  expect(problems).toEqual([]);
});
