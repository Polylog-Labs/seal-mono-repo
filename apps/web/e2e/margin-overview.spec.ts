import ethereum from "../../../config/ethereum/mainnet-config.json" with { type: "json" };
import base from "../../../config/base/mainnet-config.json" with { type: "json" };
import { forkDeployment } from "../test-support/fork-deployment";
import {
  createAccount,
  lockAccount,
  openAccountDock,
  openPage,
  unlockAccount,
} from "./fixtures/account-setup";
import { deferredResponse, installPool } from "./fixtures/seal-pool";
import { expect, test } from "./fixtures/test";

test.use({ trace: "off", screenshot: "off", video: "off" });

for (const deployment of [ethereum, base]) {
  test(`${deployment.chainName} shows the desk's positions before Overview finishes refreshing and forgets them on lock`, async ({
    page,
  }) => {
    const config = forkDeployment(deployment);
    await page.clock.install();
    await page.route("https://**/*", (route) => route.abort());
    await page.addInitScript(() =>
      localStorage.setItem("seal:trading:live:margin", "on"),
    );
    // Keep the real account lifecycle and both page hooks. Hold each new
    // network read so a missing row cannot be masked by a fast response.
    let hold: ReturnType<typeof deferredResponse> | undefined;
    let equity: number | "offline" | "closed" = 1000;
    await page.exposeFunction("readEquity", async () => {
      await hold?.promise;
      return equity;
    });
    await page.route("**/src/margin/desk.ts", (route) =>
      route.fulfill({
        contentType: "text/javascript",
        body: `
          import { testMarket } from "/e2e/fixtures/margin-market.ts";
          export const deskMarket = (config) => testMarket(config.chainId);
          export async function readDesk({ config }, signal, history, publish) {
            const market = deskMarket(config);
            const book = { market, positions: [], checkingPositions: true,
              sources: [], fees: { wallet: 2n, seal: 2n }, incomplete: false };
            publish(book);
            const equity = await window.readEquity();
            signal.throwIfAborted();
            if (equity === "offline") throw new Error("offline");
            if (equity === "closed") return;
            const data = { ...book, checkingPositions: false, positions: [{
              instrument: market.instrument, side: "long", funding: "seal",
              account: "0x" + "12".repeat(20), nonce: 1n, poolFee: 500,
              health: 2n * 10n**18n, collateral: 10n**18n,
              debt: BigInt(2000 - equity) * 10n**6n, netFundingUsd: 1000n * 10n**8n,
            }] };
            publish(data);
            return data;
          }
        `,
      }),
    );
    await installPool(page, config);
    await openAccountDock(page);
    await page
      .getByRole("button", { name: "I understand", exact: true })
      .click();
    await createAccount(page, { opened: true });
    const positions = page.getByRole("region", { name: "Margin positions" });
    await expect(positions).toContainText("$1,000.00");
    equity = 1100;
    await openPage(page, "Margin");
    await expect(page.locator(".margin-position")).toContainText("+$100.00");
    hold = deferredResponse();
    await openPage(page, "Overview");
    await expect(positions).toContainText("$1,100.00");
    await expect(positions).toHaveAttribute("aria-busy", "true");
    await expect(positions).toContainText("+$100.00");
    await expect(page.getByTestId("private-balance")).toContainText(
      "$1,100.00",
    );
    equity = 1050;
    hold.release();
    await expect(positions).toContainText("$1,050.00");
    await expect(positions).toHaveAttribute("aria-busy", "false");
    await expect(positions).toContainText("+$50.00");

    await openPage(page, "Settings");
    await page.clock.fastForward(46_000);
    hold = deferredResponse();
    await openPage(page, "Overview");
    await expect(positions).toContainText("Checking positions");
    await expect(positions.locator(".overview-margin-row")).toHaveCount(0);
    hold.release();
    await expect(positions).toContainText("$1,050.00");

    await lockAccount(page);
    hold = deferredResponse();
    await unlockAccount(page);
    await expect(positions).toContainText("Checking positions");
    await expect(positions.locator(".overview-margin-row")).toHaveCount(0);
    hold.release();
    await expect(positions).toContainText("$1,050.00");

    equity = "offline";
    await positions.getByRole("button", { name: "Refresh markets" }).click();
    await expect(positions).toContainText("balance above excludes margin");
    await expect(page.getByTestId("private-balance")).not.toContainText(
      "$1,050.00",
    );
    equity = "closed";
    await positions.getByRole("button", { name: "Refresh markets" }).click();
    await expect(positions).toHaveCount(0);
  });
}
