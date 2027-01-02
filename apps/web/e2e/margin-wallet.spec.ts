import base from "../../../config/base/mainnet-config.json" with { type: "json" };
import { forkDeployment } from "../test-support/fork-deployment";
import {
  createAccount,
  openAccountDock,
  openPage,
} from "./fixtures/account-setup";
import { accountWallet } from "./fixtures/account-wallet";
import { installPool } from "./fixtures/seal-pool";
import { expect, test } from "./fixtures/test";

test.use({ trace: "off", screenshot: "off", video: "off" });

test("declining a wallet prompt keeps the margin ticket and chart in place", async ({
  page,
  context,
}) => {
  await accountWallet(context);
  await page.route("https://**/*", (route) => route.abort());
  await page.addInitScript(() =>
    localStorage.setItem("seal:trading:live:margin", "on"),
  );
  // Keep the real review, app request lifecycle and dock. Only substitute
  // the market read and the outcome at the transaction boundary.
  await page.route("**/src/margin/desk.ts", (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: `
        import { testMarket } from "/e2e/fixtures/margin-market.ts";
        export const deskMarket = (config) => testMarket(config.chainId);
        export async function readDesk({ config }) {
          const market = deskMarket(config);
          return {
            market, fees: { wallet: 2n },
            positions: [{
              instrument: market.instrument, side: "long", funding: "wallet",
              deployment: config.sealPool.marginAdapters.find(d => d.open),
              account: "0x" + "12".repeat(20), nonce: 1n, poolFee: 500,
              collateral: 10n**18n, debt: 1000n * 10n**6n, health: 168n * 10n**16n,
            }],
            sources: [{ id: "wallet", funding: "wallet", symbol: "WETH", balance: 10n**18n }],
          };
        }
      `,
    }),
  );
  await page.route("**/src/margin/chain.ts", (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: `
        export const closingRate = null, verifyMarginRoute = null;
        const failures = [
          { code: "ACTION_REJECTED", action: "sendTransaction" },
          { info: { error: { code: 4001 }, payload: { method: "eth_signTypedData_v4" } } },
          { code: 4001 },
          { code: "INSUFFICIENT_FUNDS" },
        ];
        export async function executeWalletMargin() { throw failures.shift(); }
      `,
    }),
  );
  await installPool(page, forkDeployment(base));
  await openAccountDock(page);
  await page.getByRole("button", { name: "I understand", exact: true }).click();
  await createAccount(page, { opened: true });
  await openPage(page, "Margin");
  await page
    .getByRole("banner")
    .getByRole("button", { name: "Connect wallet" })
    .click();
  const amount = page.locator("#margin-amount");
  const review = page.getByRole("button", { name: "Review long · WETH" });
  const chart = page.locator(".mt-chart");
  const panel = page.locator(".position-request-dialog");
  await amount.fill("0.1");
  await expect(review).toBeEnabled();
  const width = (await chart.boundingBox())!.width;
  async function tryOpening() {
    await review.click();
    // With no relayer available, ETH remains the only gas option.
    await expect(page.locator(".margin-gas")).toHaveCount(0);
    await page
      .getByRole("button", { name: "Open position", exact: true })
      .click();
    await expect(amount).toHaveValue("0.1");
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    await tryOpening();
    await expect(panel).toHaveCount(0);
    expect((await chart.boundingBox())!.width).toBe(width);
  }
  await page.getByRole("button", { name: "Manage", exact: true }).click();
  await amount.fill("0.05");
  async function tryEdit() {
    await page.getByRole("button", { name: "Review changes" }).click();
    await page.getByRole("button", { name: "Confirm changes" }).click();
    await expect(amount).toHaveValue("0.05");
  }
  await tryEdit();
  await expect(panel).toHaveCount(0);
  await expect(page.locator(".margin-ticket")).not.toContainText(
    "transaction failed",
  );
  await tryEdit();
  await expect(panel).toContainText("Your wallet needs more ETH");
});
