import { expect, test, type Page } from "./fixtures/test";
import { writeFile } from "node:fs/promises";
import { AbiCoder, id } from "ethers";
import positionMocks from "../test-support/fork-deployment.ts";
import { installPool, layerPoolRpc, rpcUrl } from "./fixtures/seal-pool";
import { fundedSealPool } from "./fixtures/funded-pool";
import {
  clearSiteData,
  lockedAccount,
  restoreAccount,
  shot,
  unlockAccount,
} from "./fixtures/account-setup";
import { FIXTURE_PASSWORD } from "./fixtures/account-access";
import type { ValuationFixture } from "./fixtures/multi-asset-account";

/**
 * An open account's balance card shows USD only: the last known balance from the account file
 * (its stored prices times the current balances, with the Syncing badge while they refresh), then
 * the live figure. Never "Valuation unavailable", never a total in token amounts. Only an account
 * file that never held a valuation shows the loading skeleton (syncing) until a first price, and
 * from then on it has one.
 */

const coder = AbiCoder.defaultAbiCoder();
const selector = (signature: string) => id(signature).slice(0, 10);
const position = (symbol: string) =>
  positionMocks.walletDeployment.positions.find(
    (p) => p.symbol === symbol && p.mode === "idle",
  )!;

/** 1,000 USDC and 0.5 WETH valued at $1 and $2,000 a day ago: $2,000, as the account file keeps it. */
const STORED: ValuationFixture = {
  agoMs: 86_400_000,
  totalUsd: 2000,
  apr: 0,
  apy: 0,
  dailyUsd: 0,
  assets: [
    {
      position: position("USDC").id,
      symbol: "USDC",
      amount: "1000000000",
      usdPrice: 1,
      valueUsd: 1000,
    },
    {
      position: position("WETH").id,
      symbol: "WETH",
      amount: "500000000000000000",
      usdPrice: 2000,
      valueUsd: 1000,
    },
  ],
};

/**
 * An account holding 1,000 USDC and 0.5 WETH (idle) on the mocked Sepolia pool, saved here and
 * locked; its account file holds `valuation` if given. An idle share is one unit of its token.
 * Returns its recovery words.
 */
async function twoAssetAccount(page: Page, valuation?: ValuationFixture) {
  await installPool(page, positionMocks);
  const { commitments, phrase } = await page.evaluate(
    async ({ config, holdings, valuation }) => {
      const path = "/e2e/fixtures/multi-asset-account.ts";
      const { multiAssetAccountFixture } = await import(
        /* @vite-ignore */ path
      );
      return multiAssetAccountFixture(config, holdings, [], valuation);
    },
    {
      config: { ...positionMocks, rpcUrl },
      holdings: [
        { position: position("USDC").id, shares: "1000000000" },
        { position: position("WETH").id, shares: "500000000000000000" },
      ],
      valuation,
    },
  );
  const chain = await fundedSealPool(
    page,
    positionMocks,
    (commitments as string[]).map(BigInt),
  );
  return { chain, phrase: phrase as string };
}

/** No price service answers: SEAL's feed and Binance. */
async function blockPriceServices(page: Page) {
  await page.route("**/api/market?kind=prices", (route) => route.abort());
  await page.route("https://data-api.binance.vision/**", (route) =>
    route.abort(),
  );
}

/** The deployment's Aave oracle behind the account's RPC: WETH at `price()` (8 decimals), or a
 * read that fails (an upstream timeout) while it returns undefined. USDC's read fails too, so it
 * counts at $1 as a USD stablecoin. Every other call goes on to the pool fixtures. */
async function sepoliaOracle(page: Page, price: () => bigint | undefined) {
  const oracle = "0x00000000000000000000000000000000000000a0";
  const weth = positionMocks.tokens.find((t) => t.symbol === "WETH")!.address;
  layerPoolRpc(page, (q) => {
    const data: string = q.method === "eth_call" ? q.params[0].data : "";
    let result: string | undefined;
    if (
      data.startsWith(selector("ADDRESSES_PROVIDER()")) ||
      data.startsWith(selector("getPriceOracle()"))
    )
      result = coder.encode(["address"], [oracle]);
    else if (data.startsWith(selector("getAssetPrice(address)"))) {
      const usd = data.toLowerCase().endsWith(weth.slice(2).toLowerCase())
        ? price()
        : undefined;
      if (usd === undefined)
        return {
          jsonrpc: "2.0",
          id: q.id,
          error: { code: -32000, message: "upstream timeout" },
        };
      result = coder.encode(["uint256"], [usd]);
    }
    return result === undefined
      ? undefined
      : { jsonrpc: "2.0", id: q.id, result };
  });
}

/**
 * Every text the Overview's balance figure shows while on screen (not under the boot screen),
 * from the page's first paint: "skeleton" for its loading state.
 */
async function watchFiguresFromFirstPaint(page: Page) {
  await page.addInitScript(() => {
    const record = window as unknown as { figures: string[] };
    record.figures = [];
    const shown = (el: Element | null | undefined) =>
      !!el && el.checkVisibility({ checkVisibilityCSS: true });
    const sample = () => {
      const boot = [...document.querySelectorAll(".boot-screen")].some(shown);
      const card = document.querySelector(".overview-top .balance-card");
      if (!boot && shown(card)) {
        const text = card!.querySelector(
          '[data-testid="private-balance-skeleton"]',
        )
          ? "skeleton"
          : (card!.querySelector('[data-testid="private-balance"]')
              ?.textContent ?? "none");
        if (record.figures.at(-1) !== text) record.figures.push(text);
      }
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  return () =>
    page.evaluate(() => (window as unknown as { figures: string[] }).figures);
}

const never = /Valuation unavailable|USD total unavailable/;
/** A total written as token amounts ("1,000 USDC + 0.5 WETH"). */
const tokenAmounts = /[\d.,]+ (USDC|USDT|WETH|DAI|WBTC|wstETH)\b/;

async function expectUsdOnly(page: Page) {
  const card = page.locator(".overview-top .balance-card");
  await expect(card).not.toContainText(never);
  await expect(card.getByTestId("private-balance")).not.toHaveText(
    tokenAmounts,
  );
  expect(
    await card.evaluate((el) =>
      [...el.querySelectorAll("[aria-label]")]
        .map((node) => node.getAttribute("aria-label"))
        .join("|"),
    ),
  ).not.toMatch(never);
}

test("an account file with a stored valuation shows it in USD, syncing, from the first paint while prices are blocked, then the live figure", async ({
  page,
}) => {
  await page.clock.install();
  await blockPriceServices(page);
  await twoAssetAccount(page, STORED);
  let price: bigint | undefined;
  await sepoliaOracle(page, () => price);
  await page.reload();
  await unlockAccount(page, FIXTURE_PASSWORD);
  const card = page.locator(".overview-top .balance-card");
  const balance = card.getByTestId("private-balance");
  const badge = card.getByTestId("balance-sync");
  // The stored prices times the balances: $2,000, with the badge and "estimated balance".
  await expect(balance).toHaveText(/^\$2,000\.00/);
  await expect(badge).toHaveText("Syncing");
  await expect(card.locator(".earning-status")).toContainText(
    "estimated balance",
  );
  await expectUsdOnly(page);
  // The stored yield until live rates arrive: never "—".
  await expect(card.locator(".balance-card-bottom")).toContainText("0.00%");
  await expect(card.locator(".balance-card-bottom")).not.toContainText("—");

  // Next visit, as the owner's: from the very first paint, USD.
  const figures = await watchFiguresFromFirstPaint(page);
  await page.reload();
  await expect(balance).toHaveText(/^\$2,000\.00/);
  await expect(badge).toHaveText("Syncing");
  await page.clock.fastForward(2 * 60_000);
  await expect(balance).toHaveText(/^\$2,000\.00/);
  await expectUsdOnly(page);
  await shot(page, "balance-stored-usd-syncing");

  // The oracle answers: the live figure, and the badge goes.
  price = 2100_00000000n;
  await page.clock.fastForward(61_000);
  await expect(balance).toHaveText(/^\$2,050\.00/);
  await expect(badge).toHaveCount(0);
  const seen = await figures();
  expect(seen[0], "the first figure on screen").toMatch(/^\$2,000\.00/);
  expect(seen.filter((text) => !text.startsWith("$"))).toEqual([]);
});

test("a restore on a fresh device from the account file shows the USD figure at once", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  await blockPriceServices(page);
  const { phrase } = await twoAssetAccount(page, STORED);
  await sepoliaOracle(page, () => undefined);
  await page.reload();
  await unlockAccount(page, FIXTURE_PASSWORD);
  await expect(page.getByTestId("private-balance")).toHaveText(/^\$2,000\.00/);
  // The account file, from Settings.
  await page
    .getByRole("button", { name: "Settings", exact: true })
    .first()
    .click();
  const section = page.getByRole("region", { name: "Account and backup" });
  const downloaded = page.waitForEvent("download");
  await section.getByRole("button", { name: "Download", exact: true }).click();
  const file = (await (await downloaded).path())!;
  const words = testInfo.outputPath("recovery-words.txt");
  await writeFile(words, phrase);

  // A fresh device: nothing of this account is saved here (the same pool answers, and prices are
  // still blocked).
  await clearSiteData(page);
  await page.reload();
  await restoreAccount(page, words, undefined, { accountFile: file });
  const card = page.locator(".overview-top .balance-card");
  await expect(card.getByTestId("private-balance")).toHaveText(/^\$2,000\.00/);
  await expect(card.getByTestId("balance-sync")).toHaveText("Syncing");
  await expectUsdOnly(page);
});

test("an account file that never held a valuation waits in its loading state, syncing, then keeps the first one", async ({
  page,
}) => {
  await page.clock.install();
  await blockPriceServices(page);
  await twoAssetAccount(page);
  let price: bigint | undefined;
  await sepoliaOracle(page, () => price);
  await page.reload();
  await unlockAccount(page, FIXTURE_PASSWORD);
  const card = page.locator(".overview-top .balance-card");
  const balance = card.getByTestId("private-balance");
  const skeleton = card.getByTestId("private-balance-skeleton");
  const badge = card.getByTestId("balance-sync");
  // No price for WETH and nothing stored: the skeleton with the badge, never token amounts and
  // never a partial "$1,000.00".
  await expect(skeleton).toBeVisible();
  await expect(badge).toHaveText("Syncing");
  await expect(card).not.toContainText(tokenAmounts);
  await expect(card).not.toContainText("$1,000.00");
  await expect(card).not.toContainText(never);
  // The slow-price timer starts after the wallet finishes reading its holdings.
  await expect(card.locator(".earning-status")).toContainText(
    "Sepolia · Private balance",
  );
  await page.clock.fastForward(10_000);
  await expect(card).toContainText("Prices are taking longer than usual");
  await expect(skeleton).toBeVisible();
  await shot(page, "balance-never-valued-skeleton");

  // The first price: the live figure, and the account file keeps it.
  price = 2000_00000000n;
  await page.clock.fastForward(61_000);
  await expect(balance).toHaveText(/^\$2,000\.00/);
  await expect(badge).toHaveCount(0);
  await expect(card).not.toContainText("Prices are taking longer");
  // The account file's encrypted write lands (a person reloads seconds later, not at once).
  await page.waitForTimeout(2_000);

  // Next load, prices blocked again and this device's public price caches gone: the USD figure
  // at once, from the account file alone.
  price = undefined;
  await page.evaluate(() => {
    for (const key of Object.keys(localStorage))
      if (key.startsWith("seal:public-")) localStorage.removeItem(key);
  });
  const figures = await watchFiguresFromFirstPaint(page);
  await page.reload();
  await expect(balance).toHaveText(/^\$2,000\.00/);
  await expect(badge).toHaveText("Syncing");
  await expectUsdOnly(page);
  const seen = await figures();
  expect(seen[0], "the first figure on screen").toMatch(/^\$2,000\.00/);
  expect(seen.filter((text) => !text.startsWith("$"))).toEqual([]);
});

test("with fast prices chosen and every source down, a never-valued account waits in its loading state", async ({
  page,
}) => {
  await page.addInitScript(() =>
    localStorage.setItem("seal:price-source:v1", "binance"),
  );
  await page.route("**/api/market?kind=prices", (route) =>
    route.fulfill({ status: 503, json: { error: "down" } }),
  );
  await page.route("https://data-api.binance.vision/**", (route) =>
    route.abort(),
  );
  await twoAssetAccount(page);
  await page.reload();
  await unlockAccount(page, FIXTURE_PASSWORD);
  const card = page.locator(".overview-top .balance-card");
  await expect(card.getByTestId("private-balance-skeleton")).toBeVisible();
  await expect(card.getByTestId("balance-sync")).toHaveText("Syncing");
  await expect(card).not.toContainText(tokenAmounts);
  await expect(card).not.toContainText(never);
});

test("a reload long after the last valuation shows the last known balance, syncing, while prices fail", async ({
  page,
}) => {
  await page.clock.install();
  await blockPriceServices(page);
  await twoAssetAccount(page);
  let price: bigint | undefined = 2000_00000000n;
  await sepoliaOracle(page, () => price);
  await page.reload();
  await unlockAccount(page, FIXTURE_PASSWORD);
  const card = page.locator(".overview-top .balance-card");
  const balance = card.getByTestId("private-balance");
  const badge = card.getByTestId("balance-sync");
  await expect(balance).toHaveText(/^\$2,000\.00/);
  await expect(badge).toHaveCount(0);

  // The oracle goes down, and the account comes back two hours later: every saved public quote
  // has expired by then.
  price = undefined;
  await page.clock.fastForward(2 * 60 * 60_000);
  await page.reload();
  // Locked by now (the auto-lock delay passed): open it again.
  await expect(lockedAccount(page)).toBeVisible();
  await unlockAccount(page, FIXTURE_PASSWORD);
  // The last known balance at its last known prices, from the account file, syncing.
  await expect(balance).toHaveText(/^\$2,000\.00/);
  await expect(badge).toHaveText("Syncing");
  await expect(card.locator(".balance-card-bottom")).toContainText("0.00%");
  await expect(card.locator(".balance-card-bottom")).not.toContainText("—");
  await page.clock.fastForward(2 * 60_000);
  await expect(balance).toHaveText(/^\$2,000\.00/);
  await expect(badge).toHaveText("Syncing");
  await expectUsdOnly(page);
});
