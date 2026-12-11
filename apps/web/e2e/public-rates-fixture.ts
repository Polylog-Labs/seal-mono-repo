import type { Page } from "@playwright/test";
import ethereum from "../public/preview-config.json" with { type: "json" };

interface RateOverride {
  apr?: number;
  borrowApr?: number;
  ltv?: number;
  canSupply?: boolean;
  canBorrow?: boolean;
}

/**
 * Serves Aave rates for the sandbox. `overrides` is read on every request, so
 * a test can change a reserve (say, raise an LTV) between page loads.
 */
export async function serveAaveRates(
  page: Pick<Page, "route">,
  overrides: Record<string, RateOverride> = {},
) {
  await page.route("**/api/market?kind=rates*", (route) =>
    route.fulfill({
      json: {
        rates: ethereum.tokens.map((token) => ({
          symbol: token.symbol,
          apr: token.mode === "idle" ? 0 : 0.03,
          borrowApr: token.symbol === "WETH" ? 0.0219 : 0.0438,
          liquidationThreshold: token.symbol === "WETH" ? 0.83 : 0.78,
          liquidationPenalty: token.symbol === "WETH" ? 0.05 : 0.045,
          ltv: token.symbol === "WETH" ? 0.805 : 0.75,
          canSupply: true,
          canBorrow: true,
          ...overrides[token.symbol],
          fetchedAt: Date.now(),
        })),
      },
    }),
  );
}
