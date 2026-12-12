import type { Page } from "@playwright/test";
import { actionBenchmarks } from "../../shared/action-gas";
export async function servePublicGas(page: Page) {
  // These specs price gas in USD from SEAL's stubbed feed below. On-chain prices are the
  // default; the feed is the opt-in fast source, chosen here.
  await page.addInitScript(() =>
    localStorage.setItem("seal:price-source:v1", "binance"),
  );
  await page.route("**/api/market?kind=gas*", async (route) => {
    const chainId = Number(
      new URL(route.request().url()).searchParams.get("chainId"),
    );
    const gasPriceWei = chainId === 1 ? "2000000000" : "10000000";
    const costs = Object.fromEntries(
      actionBenchmarks
        .filter((row) => row.chainId === chainId)
        .map((row) => {
          const executionWei = BigInt(row.gas) * BigInt(gasPriceWei);
          const l1DataWei = chainId === 1 ? 0n : 1000000000000n;
          const operatorWei = chainId === 1 ? 0n : 5000n;
          return [
            row.id,
            {
              executionWei: String(executionWei),
              l1DataWei: String(l1DataWei),
              operatorWei: String(operatorWei),
              totalWei: String(executionWei + l1DataWei + operatorWei),
            },
          ];
        }),
    );
    return route.fulfill({
      json: {
        gas: {
          chainId,
          fetchedAt: await page.evaluate(() => Date.now()),
          blockNumber: 26000000,
          gasPriceWei,
          baseFeeWei: gasPriceWei,
          priorityFeeWei: "0",
          costs,
        },
      },
    });
  });
  await page.route("**/api/market?kind=prices", async (route) =>
    route.fulfill({
      json: {
        quotes: {
          WETH: {
            usd: 2500,
            updatedAt: await page.evaluate(() => Date.now()),
            source: "defillama",
          },
        },
      },
    }),
  );
}
