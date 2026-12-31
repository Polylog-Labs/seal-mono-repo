import { expect, test, type Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { formatUnits, id } from "ethers";
import type { RfqQuote, RfqTrade } from "@seal-pool/sdk/stark";
import {
  closeReceipt,
  confirmAndFinish,
  confirmReview,
  dock,
  openFundedAccount,
  overviewBalance,
  refreshUntil,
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

  const drill = environment.builder;
  if (drill === "restart" || drill === "expiry") {
    await rehearseUnknownTrade(page, problems, drill, fromBlock, rfqAdapter);
    return;
  }
  const before = await publicActivity(await context.newPage());
  await usdcQuote(page);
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
  await checkMakerDashboard(page, settled[0].hash);
  const after = await publicActivity(await context.newPage());
  expect(after.actions).toBe(before.actions + 2);
  expect(after.flows).toEqual(before.flows);
  expect(problems).toEqual([]);
});

/** Both proofs are public. The assets and amounts exchanged stay private. */
async function publicActivity(page: Page) {
  try {
    await page.goto("/stats");
    const count = page.locator(".stats-metrics strong").last();
    // The visible placeholder has no text. Number("") would report zero
    // while the indexer is still reading the new fill.
    await expect(count).toHaveText(/^\d[\d,]*$/);
    // The asset rows alone. The protocol fee table further down fills in later, from its own read.
    const flows = await page
      .locator(".stats-assets tbody tr")
      .evaluateAll((rows) =>
        rows.map((row) =>
          Array.from(
            row.querySelectorAll("td"),
            (cell) => cell.textContent,
          ).slice(0, 2),
        ),
      );
    expect(flows.length).toBeGreaterThan(0);
    return {
      actions: Number((await count.innerText()).replaceAll(",", "")),
      flows,
    };
  } finally {
    await page.close();
  }
}

/** Open the other side's real CLI export in the taker's browser. The maker
 * received USDC and paid WETH. Clearing it must leave the taker's wallet alone. */
async function checkMakerDashboard(page: Page, tx: string) {
  const folder = join(environment.directory, "maker");
  const { cli, deployment, db, keyFile } = JSON.parse(
    await readFile(join(folder, "maker.json"), "utf8"),
  );
  const file = join(folder, "dashboard.json");
  await promisify(execFile)(cli, [
    "--config",
    deployment,
    "--db",
    db,
    "--key-file",
    keyFile,
    "account",
    "export",
    file,
  ]);
  try {
    await page.goto("/relayer");
    await expect(page.getByRole("table")).toHaveCount(0);
    await page.getByRole("button", { name: "Import maker account" }).click();
    const dialog = page.getByRole("dialog", { name: "Import maker account" });
    await dialog.getByLabel("SEAL account file").setInputFiles(file);
    await dialog
      .getByLabel("Your recovery file")
      .setInputFiles(join(folder, "maker-words.txt"));
    await dialog.getByRole("button", { name: "Import maker account" }).click();
    const row = page.getByRole("row").filter({ has: page.getByTitle(tx) });
    await expect(row.getByRole("cell").nth(1)).toContainText(" WETH");
    await expect(row.getByRole("cell").nth(2)).toHaveText("5,000 USDC");
    await expect(page.getByText(/Private balances at block/)).toBeVisible();
    await page.getByRole("button", { name: "Clear private data" }).click();
    await expect(page.getByRole("table")).toHaveCount(0);
    await page.getByRole("link", { name: "Open wallet" }).click();
    await expect(await overviewBalance(page, "WETH")).toContainText("WETH");
  } finally {
    await rm(file);
  }
}

/** In these drills the browser loses confirmation after a real acceptance.
 * Reconcile both wallets independently of the relayer's in-memory trade list. */
async function rehearseUnknownTrade(
  page: Page,
  problems: string[],
  mode: "restart" | "expiry",
  fromBlock: number,
  adapter: string,
) {
  const response = page.waitForResponse(
    (r) => r.url().endsWith("/relay/rfq/quote") && r.status() === 200,
    { timeout: 120_000 },
  );
  await usdcQuote(page);
  const quote: RfqQuote = await (await response).json();
  const readInventory = async () => {
    const status = await fetch(environment.maker!.status, {
      signal: AbortSignal.timeout(5000),
    });
    expect(status.ok).toBe(true);
    const { inventory } = await status.json();
    return [
      BigInt(inventory[quote.sellPosition]),
      BigInt(inventory[quote.buyPosition]),
    ];
  };
  const [sell, buy] = await readInventory();
  const [accepted] = await Promise.all([
    page.waitForResponse(
      (r) => r.url().endsWith("/relay/rfq/accept") && r.status() === 202,
      { timeout: 240_000 },
    ),
    confirmReview(page, "Review trade", "Accept quote"),
  ]);
  expect((await accepted.json()).tradeHash).toBe(quote.tradeHash);
  const message = dock(page).getByRole("dialog", { name: "Request status" });
  await expect(message).toContainText("We couldn’t confirm the swap.", {
    timeout: 300_000,
  });
  await expect(message).not.toContainText("nothing was traded");
  await expect(message.getByRole("button", { name: "Use Swap" })).toHaveCount(
    0,
  );
  if (mode === "restart") {
    await expect(message).toContainText("Your notes stay reserved until");
  }
  await page.keyboard.press("Escape");
  await expect(message).toBeHidden();

  const calls = () =>
    transactionsSince(fromBlock, (tx) => tx.to?.toLowerCase() === adapter);
  if (mode === "restart") {
    const mined = await eventually(
      "the recovered RFQ",
      calls,
      (txs) => txs.length > 0,
    );
    expect(mined).toHaveLength(1);
    const receipt = await rpc.getTransactionReceipt(mined[0].hash);
    expect(receipt?.status).toBe(1);
    const event = receipt!.logs.find(
      (log) =>
        log.address.toLowerCase() === adapter &&
        log.topics[0] === id("RfqSettled(bytes32,bytes32,bytes32)"),
    );
    expect(event?.topics[1]).toBe(quote.tradeHash);
    expect(event?.data).toBe(quote.makerNote + quote.takerNote.slice(2));
    const balances = await refreshUntil(page, "WETH");
    // This pair pays idle WETH one-for-one. The wallet rounds down to
    // six places and can display the token balance without a USD price.
    const weth = formatUnits(BigInt(quote.buyShares) / 10n ** 12n, 6).replace(
      /\.0$/,
      "",
    );
    await expect(
      balances
        .getByTestId("asset-WETH")
        .getByText(`${weth} WETH`, { exact: true }),
    ).toBeVisible();
    await expect(balances.getByTestId("asset-USDC")).toHaveCount(0);
    await expect
      .poll(readInventory, { timeout: 120_000 })
      .toEqual([
        sell + BigInt(quote.sellShares),
        buy - BigInt(quote.buyShares),
      ]);
    // A dropped connection is possible while the process is down. After
    // restart the trade is unknown even though the payment was received.
    const path = `/relay/rfq/trades/${quote.tradeHash}`;
    const missing = await fetch(new URL(path, environment.relayerUrl), {
      signal: AbortSignal.timeout(5000),
    });
    expect(missing.status).toBe(404);
    expect((await missing.json()).error).toBe("unknown_trade");
    expect(
      problems.filter((problem) => problem !== `relayer 404 GET ${path}`),
    ).toEqual([]);
  } else {
    await eventually(
      "expiry and nonce repair",
      async () => {
        const head = await rpc.getBlock("latest");
        if (!head || head.timestamp <= Number(quote.deadline)) return false;
        const executor = environment.executor.toLowerCase();
        const repairs = await transactionsSince(
          fromBlock,
          (tx) =>
            tx.from.toLowerCase() === executor &&
            tx.to?.toLowerCase() === executor,
        );
        return repairs.length === 1;
      },
      Boolean,
    );
    expect(await calls()).toHaveLength(0);
    const balances = await refreshUntil(page, "USDC");
    await expect(balances.getByTestId("asset-USDC")).toContainText(/5,000/);
    await expect(balances.getByTestId("asset-WETH")).toHaveCount(0);
    expect(await readInventory()).toEqual([sell, buy]);
    expect(problems).toEqual([]);
  }
}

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

async function usdcQuote(page: Page) {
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
}

test("private quote: a refused leg needs a reviewed split before a market order after expiry", async ({
  page,
  context,
}) => {
  test.skip(!environment.maker, "The stack runs no RFQ maker");
  const { problems } = await openFundedAccount(page, context, {
    tokens: { USDC: "6000" },
    eth: "1",
  });
  await walletDeposit(page, "USDC", "5000");

  // Use the local maker's real quote and the browser prover. Only the
  // decision after the taker submits its leg is simulated.
  const response = page.waitForResponse(
    (r) => r.url().endsWith("/relay/rfq/quote") && r.status() === 200,
    { timeout: 120_000 },
  );
  await usdcQuote(page);
  const quote: RfqQuote = await (await response).json();
  const refused = {
    state: "refused",
    tradeHash: quote.tradeHash,
    reason: "The maker declined.",
  } satisfies RfqTrade;
  await page.route("**/relay/rfq/accept", async (route) => {
    const { quoteId, leg } = route.request().postDataJSON();
    expect(quoteId).toBe(quote.quoteId);
    expect(leg.pv).toHaveLength(76);
    expect(leg.proof).toMatch(/^0x[0-9a-f]+$/i);
    // Keep the reply pending until the proof can no longer be cancelled.
    await expect(
      page.getByRole("button", { name: "Cancel proof generation" }),
    ).toHaveCount(0);
    await route.fulfill({ json: refused });
  });
  // A refusal is the expected outcome here. The success helper treats
  // a request status dialog as an error, even as its text is appearing.
  await confirmReview(page, "Review trade", "Accept quote");
  const refusal = dock(page).getByRole("dialog", { name: "Request status" });
  await expect(refusal).toBeVisible({ timeout: 300_000 });
  await expect(refusal).toContainText(
    "We couldn’t confirm the swap. It may still settle.",
  );
  await expect(refusal).not.toContainText("nothing was traded");
  await expect(refusal.getByRole("button", { name: "Use Swap" })).toHaveCount(
    0,
  );
  await expect(refusal).toContainText("Your notes stay reserved until");
  await page.keyboard.press("Escape");
  await expect(refusal).toBeHidden();

  // Anvil mines every 12 seconds. Advancing just the chain clock would
  // make its head too far ahead of the relayer to issue the split quote.
  await eventually(
    "a block after the refused trade expires",
    () => rpc.getBlock("latest"),
    (block) => block !== null && block.timestamp > Number(quote.deadline),
    225,
  );
  await refreshUntil(page, "USDC");
  const swap = await openSwap(page, "Swap", "USDC", "WETH");
  await swap.getByRole("textbox", { name: "Swap amount" }).fill("2000");
  await expect(
    swap.getByRole("status", { name: "Estimated swap output" }),
  ).toHaveText(/^\d[\d,]*\.\d*[1-9]/, { timeout: 90_000 });
  await swap.getByRole("button", { name: "Review swap" }).click();
  const review = page.getByRole("dialog", { name: "Review swap" });
  await expect(review).toContainText("This needs 2 private proofs", {
    timeout: 60_000,
  });
  await expect(review.getByText(/Hold the whole/)).toHaveCount(0);
  // The split must disclose either the additional USDC cost or wallet gas.
  const splitCost = review.getByRole("definition").filter({
    hasText:
      /^(?:[\d,.]*[1-9][\d,.]* USDC · on top of your sale|Gas paid in ETH by your wallet)$/,
  });
  await expect(splitCost).toBeVisible();
  await expect(review.getByText(/^(Solver gas|Relayer fee|None)$/)).toHaveCount(
    0,
  );
  expect(problems).toEqual([]);
});
