import { INTENT_ADAPTER, SEAL_POOL } from "@seal-pool/sdk/stark";
import { expect, test, type Page } from "./fixtures/test";
import { mkdir } from "node:fs/promises";
import { id, toBeHex, ZeroAddress, ZeroHash } from "ethers";
import mock from "../test-support/fork-deployment.ts";
import { unlockAccount } from "./fixtures/account-setup";
import {
  emptySealPool,
  installPool,
  layerPoolRpc,
  rpcUrl,
} from "./fixtures/seal-pool";

/**
 * Swaps on the Activity page, in the app, from the account's own records: each swap is one row
 * with both tokens' logos and what it sold and bought, and its detail says where it stands as the
 * row does. The account (fixtures/swap-activity-account.ts) placed two market swaps: one filled,
 * whose activity names its order, and one still
 * in its auction. The pool records the order spend and the credit to the account.
 */

/** `FIXTURE_PASSWORD` of fixtures/account-access.ts, which runs in the page. */
const FIXTURE_PASSWORD = "fixture passphrase with seven plain words";
const pool = mock.walletDeployment;
const position = (symbol: string) =>
  pool.positions.find((p) => p.symbol === symbol && p.mode === "idle")!;
const dai = position("DAI"),
  usdc = position("USDC"),
  weth = position("WETH");
const now = Math.floor(Date.now() / 1000);
const filled = {
  id: id("activity swaps: the filled market swap"),
  sellPosition: dai.id,
  // Idle DAI shares use the token decimals.
  sellShares: (3000n * 10n ** 18n).toString(),
  buyPosition: usdc.id,
  buys: "USDC",
  startAmount: "3001000000",
  endAmount: "2985000000",
  // Yesterday.
  auctionStart: now - 26 * 3600,
  expiresAt: now - 26 * 3600 + 300,
  sold: {
    token: "DAI",
    amount: (3000n * 10n ** 18n).toString(),
    detail: "3,000 DAI",
  },
};
const open = {
  id: id("activity swaps: the market swap in its auction"),
  sellPosition: usdc.id,
  sellShares: (100n * 10n ** 6n).toString(),
  buyPosition: weth.id,
  startAmount: "33500000000000000",
  endAmount: "33100000000000000",
  auctionStart: now - 30,
  expiresAt: now + 900,
  sold: { token: "USDC", amount: "100000000", detail: "100 USDC" },
  buys: "WETH",
};
const FILL_TX = id("activity swaps: the fill");

/** Writes a screenshot when SEAL_ACTIVITY_SHOTS names a directory. */
async function shot(page: Page, name: string) {
  const dir = process.env.SEAL_ACTIVITY_SHOTS;
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  await page.waitForTimeout(500);
  await page.screenshot({
    path: `${dir}/${name}-${page.viewportSize()?.width}.png`,
    fullPage: true,
  });
}

async function openActivity(page: Page) {
  const mobile = page.getByRole("navigation", { name: "Mobile navigation" });
  if (await mobile.isVisible()) {
    await mobile.getByRole("button", { name: "Activity", exact: true }).click();
  } else
    await page
      .getByRole("button", { name: "Activity", exact: true })
      .first()
      .click();
}

for (const [name, viewport] of [
  ["desktop", { width: 1440, height: 1000 }],
  ["phone", { width: 390, height: 900 }],
] as const)
  test(`a swap shows what it sold and bought, with both logos, and its detail agrees (${name})`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await installPool(page, mock);
    const creditAmount = 2998_710000n;
    const { commitment, depositHint } = await page.evaluate(
      async ({ config, filled, open, bought }) => {
        const path = "/e2e/fixtures/swap-activity-account.ts";
        const { swapActivityAccountFixture } = await import(
          /* @vite-ignore */ path
        );
        return swapActivityAccountFixture(config, filled, open, bought);
      },
      {
        config: { ...mock, rpcUrl },
        filled,
        open,
        bought: creditAmount.toString(),
      },
    );
    const spend = SEAL_POOL.encodeEventLog("Transact", [
      toBeHex(1, 32),
      toBeHex(2, 32),
      toBeHex(101, 32),
      toBeHex(102, 32),
      toBeHex(103, 32),
      0,
      ZeroHash,
      ZeroHash,
    ]);
    const adapter = mock.sealPool.intentAdapter!;
    const payout = SEAL_POOL.encodeEventLog("Payout", [
      dai.id,
      filled.sellShares,
      filled.sold.amount,
      adapter,
      ZeroAddress,
      0n,
    ]);
    const credit = SEAL_POOL.encodeEventLog("Deposit", [
      usdc.id,
      commitment,
      3,
      creditAmount,
      creditAmount,
      depositHint,
    ]);
    await emptySealPool(
      page,
      mock,
      undefined,
      [spend, payout, credit].map((event) => ({
        ...event,
        transactionHash: FILL_TX,
      })),
    );
    const receipt = {
      ...INTENT_ADAPTER.encodeEventLog("IntentFilled", [
        filled.id,
        ZeroAddress,
        dai.id,
        usdc.id,
        filled.sold.amount,
        creditAmount,
        0n,
        creditAmount,
        commitment,
      ]),
      address: adapter,
      blockNumber: toBeHex(pool.fromBlock + 1),
      blockHash: id("SealPool head"),
      transactionHash: FILL_TX,
      transactionIndex: "0x0",
      logIndex: "0x3",
      removed: false,
    };
    layerPoolRpc(page, (call) => {
      if (
        call.method === "eth_getLogs" &&
        call.params[0].address === adapter.toLowerCase()
      )
        return { jsonrpc: "2.0", id: call.id, result: [receipt] };
    });
    await page.reload();
    await unlockAccount(page, FIXTURE_PASSWORD);
    const rows = page.locator(".account-activity-list .activity-row");
    // Overview's recent activity reads a stablecoin as money, to the cent; other tokens as ever.
    const recent = rows.filter({ hasText: "2,998.71 USDC" });
    await expect(recent.locator(".activity-swap-sold")).toHaveText(
      "3,000.00 DAI",
      { timeout: 60_000 },
    );
    const pending = rows.filter({ hasText: "0.0331 WETH" });
    await expect(pending.locator(".activity-swap-sold")).toHaveText(
      "100.00 USDC",
    );
    await shot(page, "overview-rows");
    // The Activity page keeps the amounts as recorded.
    await openActivity(page);

    const done = rows.filter({ hasText: "2,998.71 USDC" });
    // One row per swap: the activity references the same swap as its order, not a second row.
    await expect(done).toHaveCount(1, { timeout: 60_000 });
    await expect(rows.filter({ hasText: "3,000 DAI" })).toHaveCount(1);
    await expect(done).toContainText("Swap");
    await expect(done).toContainText("Filled");
    // Both tokens' logos, sold then bought, overlapping; a swap mark, not a transfer's arrow.
    const logos = done.locator(".activity-icon .token-pair .asset-logo img");
    await expect(logos).toHaveCount(2);
    await expect(logos.nth(0)).toHaveAttribute("src", /dai\.png/);
    await expect(logos.nth(1)).toHaveAttribute("src", /usdc\.png/);
    await expect(
      done.locator(".activity-icon .activity-swap-mark"),
    ).toBeVisible();
    const sold = done.locator(".activity-swap-sold");
    const bought = done.locator(".activity-swap-bought");
    await expect(sold).toHaveText("3,000 DAI");
    await expect(bought).toHaveText("2,998.71 USDC");
    const arrow = done.locator(".activity-swap-arrow");
    await expect(arrow).toHaveText("→");
    const soldBox = (await sold.boundingBox())!;
    const boughtBox = (await bought.boundingBox())!;
    if (name === "desktop") {
      // "3,000 DAI → 2,998.71 USDC" on one line.
      await expect(arrow).toBeVisible();
      expect(Math.abs(boughtBox.y - soldBox.y)).toBeLessThan(4);
      expect(boughtBox.x).toBeGreaterThan(soldBox.x + soldBox.width);
    } else {
      // "−3,000 DAI" over "+2,998.71 USDC".
      await expect(arrow).toBeHidden();
      expect(boughtBox.y).toBeGreaterThanOrEqual(
        soldBox.y + soldBox.height - 1,
      );
      const sign = (locator: typeof sold) =>
        locator.evaluate((el) => getComputedStyle(el, "::before").content);
      expect(await sign(sold)).toBe('"−"');
      expect(await sign(bought)).toBe('"+"');
    }
    // Still in its auction: its minimum, marked as one, and where it stands.
    const waiting = rows.filter({ hasText: "100 USDC" });
    await expect(waiting).toHaveCount(1);
    await expect(waiting.locator(".activity-swap-bought")).toHaveText(
      "0.0331 WETH min",
    );
    await expect(waiting).toContainText("Sent to solvers");
    await expect(
      waiting.locator(".activity-icon .token-pair .asset-logo img"),
    ).toHaveCount(2);
    await shot(page, "swap-rows");

    // Its detail reads the same order as its row: filled, with both sides.
    await done.click();
    const panel = page.getByRole("region", { name: "Swap", exact: true });
    await expect(panel).toBeVisible();
    await expect(panel.getByText("Filled", { exact: true })).toBeVisible();
    await expect(panel.getByText("Sent to solvers")).toHaveCount(0);
    // Both sides as its headline, the rate under them, the route beside its status.
    const value = (label: string) =>
      panel.locator(
        ".activity-detail-lead > div, .activity-detail-facts > div",
        {
          has: page.locator("dt", { hasText: new RegExp(`^${label}$`) }),
        },
      );
    await expect(value("Sold").locator("dd")).toHaveText("3,000 DAI");
    await expect(value("Sold").locator("dd img")).toHaveAttribute(
      "src",
      /dai\.png/,
    );
    await expect(value("Received").locator("dd")).toHaveText("2,998.71 USDC");
    await expect(value("Received").locator("dd img")).toHaveAttribute(
      "src",
      /usdc\.png/,
    );
    await expect(value("Effective rate").locator("dd")).toHaveText(
      "1 DAI = 0.9996 USDC",
    );
    await expect(panel.locator(".activity-detail-meta")).toContainText(
      "Market",
    );
    await expect(panel.getByRole("link", { name: /Fill/ })).toHaveAttribute(
      "href",
      `https://sepolia.etherscan.io/tx/${FILL_TX}`,
    );
    await shot(page, "swap-detail");
    // The public feed reuses the wallet's logs and verifies the adapter's
    // event. The open auction has no public fill. Only the exact proof opens.
    await page
      .getByRole("button", { name: "Pool activity", exact: true })
      .click();
    await expect(rows).toHaveCount(1);
    await expect(done).toContainText("Yours");
    await expect(sold).toHaveText("3,000 DAI");
    await expect(bought).toHaveText("2,998.71 USDC");
    await expect(done).not.toContainText("Filled");
    await expect(done).toHaveAttribute("aria-expanded", "false");
    await done.click();
    await expect(panel).toBeVisible();
    await expect(value("Received").locator("dd")).toHaveText("2,998.71 USDC");
  });
