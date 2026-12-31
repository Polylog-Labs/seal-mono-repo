import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { TradeUsd, tradeValue } from "./TradeUsd";

const prices = {
  USDC: { usd: 1, updatedAt: 1 },
  ETH: { usd: 1582, updatedAt: 1 },
};
const sell = tradeValue(prices, "USDC", "10");
const render = (buy?: number, sold?: number) =>
  renderToStaticMarkup(<TradeUsd value={buy} sold={sold} />).replace(
    /<[^>]+>/g,
    "",
  );

it("compares the exact token values before rounding either side to cents", () => {
  expect(render(sell)).toBe("≈ $10.00");
  expect(render(tradeValue(prices, "ETH", "0.006344"), sell)).toBe(
    "≈ $10.04 (+0.36%)",
  );
  expect(render(tradeValue(prices, "ETH", "0.006255"), sell)).toBe(
    "≈ $9.90 (-1.05%)",
  );
});

it("omits a comparison when either price is unavailable", () => {
  expect(render(tradeValue(prices, "DAI", "10"), sell)).toBe("≈ —");
  expect(render(sell, undefined)).toBe("≈ $10.00");
  for (const amount of ["", "0", "1.1.1", "Infinity"])
    expect(tradeValue(prices, "ETH", amount)).toBeUndefined();
});
