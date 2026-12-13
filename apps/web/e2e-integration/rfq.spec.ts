import { expect, test } from "@playwright/test";
import {
  closeReceipt,
  confirmAndFinish,
  openFundedAccount,
  overviewBalance,
  walletDeposit,
} from "./fixtures/app";
import { openSwap } from "./fixtures/swap";
import {
  config,
  environment,
  forkAddress,
  eventually,
  rpc,
  transactionsSince,
} from "./fixtures/environment";

test("private quote: the local maker quotes USDC for WETH and the pair settles", async ({
  page,
  context,
}) => {
  test.skip(!environment.maker, "The stack runs no RFQ maker");
  const rfqAdapter = forkAddress("rfqAdapter").toLowerCase();
  const { problems } = await openFundedAccount(page, context, {
    tokens: { USDC: "6000" },
    eth: "1",
  });
  await walletDeposit(page, "USDC", "5000");
  const fromBlock = await rpc.getBlockNumber();

  const swap = await openSwap(page, "Private quotes", "USDC", "WETH");
  await swap.getByRole("button", { name: "Swap settings" }).click();
  await swap
    .getByRole("textbox", { name: "Custom maximum slippage (%)" })
    .fill("2");
  await swap.getByRole("button", { name: "Close swap settings" }).click();
  await swap.getByRole("textbox", { name: "Swap amount" }).fill("5000");
  await swap.getByRole("button", { name: "Get best quote" }).click();
  // The hosted maker quotes before either party proves a leg.
  const quotes = swap.locator("fieldset.dark-pool-quotes");
  await expect(quotes).toContainText(/1 quote|\d+ quotes/, {
    timeout: 120_000,
  });
  // The best quote within max slippage opens for review by itself.
  await expect(swap.getByRole("button", { name: "Accept quote" })).toBeVisible({
    timeout: 60_000,
  });
  if (config.fork?.chainId === 1) {
    const review = page.getByRole("dialog", { name: "Review trade" });
    await expect(
      review.getByText("Network cost", { exact: true }),
    ).toBeVisible();
    await expect(review.getByText("Spread", { exact: true })).toBeVisible();
    await expect(review.getByText(/^−0\.\d+ WETH$/)).toHaveCount(2);
  }
  await confirmAndFinish(
    page,
    "Review trade",
    "Accept quote",
    "Swap complete",
    900_000,
  );

  // Both legs settled through the RFQ adapter, and the account holds WETH.
  const settled = await eventually(
    "the RFQ settlement",
    () =>
      transactionsSince(fromBlock, (tx) => tx.to?.toLowerCase() === rfqAdapter),
    (txs) => txs.length > 0,
    300,
  );
  expect(settled.length).toBeGreaterThan(0);
  await closeReceipt(page);
  await expect(await overviewBalance(page, "WETH")).toContainText("WETH");
  expect(problems).toEqual([]);
});

test("private quote: native ETH in Aave settles into USDC with quoted costs", async ({
  page,
  context,
}) => {
  test.skip(environment.maker?.mode !== "live", "The fork needs a live maker");
  const rfqAdapter = forkAddress("rfqAdapter").toLowerCase();
  const { problems } = await openFundedAccount(page, context, { eth: "3" });
  await walletDeposit(page, "ETH", "2", "aave");
  const fromBlock = await rpc.getBlockNumber();

  const swap = await openSwap(page, "Private quotes", "ETH", "USDC");
  await swap.getByRole("textbox", { name: "Swap amount" }).fill("1");
  await swap.getByRole("button", { name: "Get best quote" }).click();

  const quotes = swap.locator("fieldset.dark-pool-quotes");
  await expect(quotes).toContainText("Outside slippage");
  await expect(quotes).toContainText(/Network cost [\d,.]+ USDC/);
  await expect(quotes).toContainText(/Spread [\d,.]+ USDC/);
  await expect(quotes.getByRole("radio")).toBeDisabled();

  await swap.getByRole("button", { name: "Change slippage" }).click();
  await swap
    .getByRole("textbox", { name: "Custom maximum slippage (%)" })
    .fill("3");
  await swap.getByRole("button", { name: "Close swap settings" }).click();
  await swap.getByRole("button", { name: "Review trade" }).click();
  const review = page.getByRole("dialog", { name: "Review trade" });
  await expect(review.getByText("Network cost", { exact: true })).toBeVisible();
  await expect(review.getByText("Spread", { exact: true })).toBeVisible();
  await expect(review.getByText(/^−[\d,.]+ USDC$/)).toHaveCount(2);

  await confirmAndFinish(page, "Review trade", "Accept quote", "Swap complete");
  const settled = await eventually(
    "the native ETH RFQ settlement",
    () =>
      transactionsSince(fromBlock, (tx) => tx.to?.toLowerCase() === rfqAdapter),
    (txs) => txs.length > 0,
    300,
  );
  expect(settled.length).toBeGreaterThan(0);
  await closeReceipt(page);
  const balances = await overviewBalance(page, "USDC");
  await expect(balances.getByTestId("asset-USDC")).toContainText(/\$[1-9]/);
  expect(problems).toEqual([]);
});

test("private quote: WBTC settles into wstETH through the funded maker", async ({
  page,
  context,
}) => {
  test.skip(environment.maker?.mode !== "live", "The fork needs a live maker");
  const rfqAdapter = forkAddress("rfqAdapter").toLowerCase();
  const { problems } = await openFundedAccount(page, context, {
    eth: "1",
    tokens: { WBTC: "0.08" },
  });
  await walletDeposit(page, "WBTC", "0.07", "idle");
  const swap = await openSwap(page, "Private quotes", "WBTC", "wstETH");
  await swap.getByRole("button", { name: "Swap settings" }).click();
  await swap
    .getByRole("textbox", { name: "Custom maximum slippage (%)" })
    .fill("3");
  await swap.getByRole("button", { name: "Close swap settings" }).click();
  await swap.getByRole("textbox", { name: "Swap amount" }).fill("0.05");
  await swap.getByRole("button", { name: "Get best quote" }).click();
  const review = page.getByRole("dialog", { name: "Review trade" });
  await expect(review.getByText("Network cost", { exact: true })).toBeVisible();
  const fromBlock = await rpc.getBlockNumber();
  await confirmAndFinish(page, "Review trade", "Accept quote", "Swap complete");
  await eventually(
    "the WBTC to wstETH RFQ settlement",
    () =>
      transactionsSince(fromBlock, (tx) => tx.to?.toLowerCase() === rfqAdapter),
    (txs) => txs.length > 0,
    300,
  );
  await closeReceipt(page);
  const balances = await overviewBalance(page, "wstETH");
  await expect(balances.getByTestId("asset-wstETH")).toContainText(
    /[1-9][\d.]* wstETH/,
  );
  expect(problems).toEqual([]);
});

test("private quote: a refused network fee is distinguished from insufficient liquidity", async ({
  page,
  context,
}) => {
  test.skip(
    !environment.maker || config.fork?.chainId !== 1,
    "This exercises Ethereum fee review on the local fork.",
  );
  await openFundedAccount(page, context, {
    tokens: { USDC: "6000" },
    eth: "1",
  });
  await walletDeposit(page, "USDC", "5000");
  // Preserve the real maker's offer, apart from its disclosed network charge.
  // The quote must be discarded before the wallet offers to prove a leg.
  let quoted = false;
  await page.route("**/relay/rfq/quote", async (route) => {
    const response = await route.fetch();
    // The SDK must solve the relayer's admission challenge before the maker
    // returns a quote. Only modify the successful reply to the stamped request.
    if (response.status() === 428) return route.fulfill({ response });
    expect(response.status()).toBe(200);
    const quote = await response.json();
    expect(quote.costs.networkShares).toMatch(/^\d+$/);
    quote.costs.networkShares = quote.buyShares;
    quoted = true;
    await route.fulfill({ response, json: quote });
  });
  const swap = await openSwap(page, "Private quotes", "USDC", "WETH");
  await swap.getByRole("textbox", { name: "Swap amount" }).fill("5000");
  await swap.getByRole("button", { name: "Get best quote" }).click();
  await expect(swap.getByRole("alert")).toContainText(
    "The quoted network fee didn’t pass the wallet’s checks.",
    { timeout: 120_000 },
  );
  expect(quoted).toBe(true);
  await expect(swap.getByRole("button", { name: "Accept quote" })).toHaveCount(
    0,
  );
});
