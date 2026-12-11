import { describe, expect, it } from "vitest";
import { parseBinancePrices } from "./binance-prices";
import { parseMarketQuotes } from "./market-data";

const now = 1_800_000_000_000;
const ticker = (symbol: string, lastPrice: string, closeTime = now) => ({
  symbol,
  lastPrice,
  closeTime,
  count: 10,
});
describe("Binance portfolio estimates", () => {
  it("uses USDT as USD, ETH for WETH, and the actual WBTC and gold markets", () => {
    const quotes = parseBinancePrices(
      [
        ticker("ETHUSDT", "2400"),
        ticker("WBTCUSDT", "79800"),
        ticker("BTCUSDT", "80000"),
        ticker("USDCUSDT", "0.99"),
        ticker("XAUTUSDT", "4020"),
        ticker("PAXGUSDT", "4050"),
      ],
      now,
    );
    expect(quotes.WETH?.usd).toBe(2400);
    expect(quotes.WBTC?.usd).toBe(79800);
    expect(quotes.USDC?.usd).toBe(0.99);
    expect(quotes.USDT?.usd).toBe(1);
    expect(quotes.XAUT?.usd).toBe(4020);
    expect(quotes.wstETH).toBeUndefined();
    expect(quotes.DAI).toBeUndefined();
    expect(quotes.EURC).toBeUndefined();
    expect(parseMarketQuotes(quotes, now).WETH?.source).toBe("binance");
  });
  it("rejects stale, future, inactive and malformed quotes without inventing a stablecoin price", () => {
    expect(
      parseBinancePrices(
        [
          ticker("ETHUSDT", "0"),
          ticker("USDCUSDT", "NaN"),
          ticker("WBTCUSDT", "80000", now - 300_000),
          ticker("XAUTUSDT", "4000", now + 60_000),
          { ...ticker("ETHUSDT", "2400"), count: 0 },
          ticker("constructor", "1"),
          null,
        ],
        now,
      ),
    ).toEqual({});
    expect(parseBinancePrices({ code: -1003 }, now)).toEqual({});
  });
});
