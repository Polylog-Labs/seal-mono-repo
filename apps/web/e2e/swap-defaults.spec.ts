import { ZeroAddress, ZeroHash } from "ethers";
import { expect, test, type Page } from "./fixtures/test";
import {
  createAccount,
  openPage,
  unlockAccount,
} from "./fixtures/account-setup";
import { FIXTURE_PASSWORD } from "./fixtures/account-access";
import { fundedSealPool } from "./fixtures/funded-pool";
import { deferredResponse, installPool, rpcUrl } from "./fixtures/seal-pool";
import mock, { forkDeployment } from "../test-support/fork-deployment.ts";

const native = {
  id: ZeroHash,
  token: ZeroAddress,
  symbol: "ETH",
  decimals: 18,
  mode: "idle",
} as const;

const ticket = (page: Page) =>
  page.getByRole("region", { name: "Swap assets" });

async function expectPair(page: Page, sell: string, buy: string) {
  await expect(
    ticket(page).getByRole("button", { name: "Swap from" }),
  ).toHaveText(sell);
  await expect(
    ticket(page).getByRole("button", { name: "Swap to" }),
  ).toHaveText(buy);
}

for (const [name, positions] of [
  ["native ETH first", [native, ...mock.sealPool.positions]],
  ["reversed listings", [...mock.sealPool.positions].reverse()],
] as const) {
  test(`Swap starts with USDC to USDT and keeps a chosen direction (${name})`, async ({
    page,
  }) => {
    await installPool(
      page,
      forkDeployment({ ...mock, sealPool: { ...mock.sealPool, positions } }),
    );
    await createAccount(page, { skipCheck: true });
    await openPage(page, "Swap");
    await expectPair(page, "USDC", "USDT");
    await ticket(page)
      .getByRole("button", { name: "Reverse swap direction" })
      .click();
    await expectPair(page, "USDT", "USDC");
    await openPage(page, "Overview");
    await openPage(page, "Swap");
    await expectPair(page, "USDT", "USDC");
  });
}

async function openWhileSyncing(page: Page) {
  await installPool(page, mock);
  const holding = (symbol: string, mode: string, shares: bigint) => ({
    position: mock.walletDeployment.positions.find(
      (p) => p.symbol === symbol && p.mode === mode,
    )!.id,
    shares: String(shares),
  });
  const commitments: string[] = await page.evaluate(
    async ({ config, holdings }) => {
      const path = "/e2e/fixtures/multi-asset-account.ts";
      const { multiAssetAccountFixture } = await import(
        /* @vite-ignore */ path
      );
      return (await multiAssetAccountFixture(config, holdings)).commitments;
    },
    {
      config: { ...mock, rpcUrl },
      // USDT beats USDC across both positions. The sale spends one at a time.
      holdings: [
        holding("USDC", "idle", 100_000000n),
        holding("USDT", "idle", 60_000000n),
        holding("USDT", "aave", 75_000000_000000n),
        holding("WETH", "idle", 10n ** 17n),
      ],
    },
  );
  const pool = await fundedSealPool(page, mock, commitments.map(BigInt));
  pool.hold();
  await page.reload();
  await unlockAccount(page, FIXTURE_PASSWORD);
  await openPage(page, "Swap");
  await expectPair(page, "USDC", "USDT");
  return pool;
}

test("Swap picks the largest available token when balances arrive", async ({
  page,
}) => {
  const pool = await openWhileSyncing(page);
  pool.release();
  await expectPair(page, "USDT", "USDC");
  await expect(ticket(page)).toContainText("Balance: 75 · Aave");
});

test("returning from Shield preserves the chosen selling position and amount", async ({
  page,
}) => {
  const pool = await openWhileSyncing(page);
  pool.release();
  await expectPair(page, "USDT", "USDC");
  const idle = ticket(page)
    .getByRole("group", { name: "Sell from" })
    .getByRole("button", { name: /^Idle/ });
  await idle.click();
  const amount = ticket(page).getByRole("textbox", { name: "Swap amount" });
  await amount.fill("35");
  await openPage(page, "Shield");
  await expect(ticket(page)).toBeHidden();
  await openPage(page, "Swap");
  await expectPair(page, "USDT", "USDC");
  await expect(amount).toHaveValue("35");
  await expect(idle).toHaveAttribute("aria-pressed", "true");
  await expect(ticket(page)).toContainText("Balance: 60 · Idle");
});

test("an asset's Swap button keeps that asset even when another holds more", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const pool = await openWhileSyncing(page);
  pool.release();
  await expectPair(page, "USDT", "USDC");
  await openPage(page, "Overview");
  await page
    .getByTestId("asset-USDC")
    .getByRole("button", { name: /^USDC/ })
    .click();
  await page
    .locator(".asset-page")
    .getByRole("button", { name: "Swap", exact: true })
    .click();
  await expectPair(page, "USDC", "USDT");
});

test("a more valuable 0.1 WETH starts a swap to USDC once prices arrive", async ({
  page,
}) => {
  const prices = deferredResponse();
  await page.addInitScript(() =>
    localStorage.setItem("seal:price-source:v1", "binance"),
  );
  await page.route("https://data-api.binance.vision/**", (route) =>
    route.abort(),
  );
  await page.route("**/api/market?kind=prices", async (route) => {
    await prices.promise;
    await route.fulfill({
      json: {
        quotes: {
          USDC: { usd: 1, updatedAt: Date.now() },
          USDT: { usd: 1, updatedAt: Date.now() },
          WETH: { usd: 2000, updatedAt: Date.now() },
        },
      },
    });
  });
  const pool = await openWhileSyncing(page);
  pool.release();
  await expectPair(page, "USDT", "USDC");
  prices.release();
  await expectPair(page, "WETH", "USDC");
  await expect(ticket(page)).toContainText("Balance: 0.1 · Idle");
});

test("a buy asset chosen before sync stays selected across visits", async ({
  page,
}) => {
  const pool = await openWhileSyncing(page);
  await ticket(page).getByRole("button", { name: "Swap to" }).click();
  await page.getByRole("option", { name: /^WETH\b/ }).click();
  pool.release();
  await expect(ticket(page)).toContainText("Balance: 100 · Idle");
  await expectPair(page, "USDC", "WETH");
  await openPage(page, "Overview");
  await openPage(page, "Swap");
  await expectPair(page, "USDC", "WETH");
});

test("loading balances never changes the asset of an entered amount", async ({
  page,
}) => {
  const pool = await openWhileSyncing(page);
  const amount = ticket(page).getByLabel("Swap amount", { exact: true });
  await amount.fill("10");
  pool.release();
  await expect(ticket(page)).toContainText("Balance: 100 · Idle");
  await expectPair(page, "USDC", "USDT");
  await expect(amount).toHaveValue("10");
});

test("the sandbox also starts with the largest private balance", async ({
  page,
}) => {
  await page.goto("/sandbox?network=ethereum#swap");
  await expectPair(page, "USDC", "USDT");
  await page.evaluate(() => {
    const key = Object.keys(localStorage).find((key) =>
      key.startsWith("seal:demo-account:v3:"),
    )!;
    const snapshot = JSON.parse(localStorage.getItem(key)!);
    snapshot.account.balances.USDT = "50000000000";
    localStorage.setItem(key, JSON.stringify(snapshot));
  });
  await page.reload();
  await expectPair(page, "USDT", "USDC");
});
