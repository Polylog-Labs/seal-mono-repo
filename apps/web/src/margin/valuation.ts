import { marginPair } from "../../../shared/margin-markets.ts";
import type { MarginMarket, PositionDetails, Reserve } from "./quotes.ts";

/** Match the Aave USD price feed. Keep even a negative equity or funding balance signed. */
export const USD = 100_000_000n;
export const asDollars = (value: bigint) => Number(value) / Number(USD);

export function tokenUsd(
  amount: bigint,
  reserve: Reserve,
  price = reserve.price,
) {
  if (price <= 0n) throw new Error("Missing margin price.");
  return (amount * price) / 10n ** BigInt(reserve.decimals);
}

export function positionValue(market: MarginMarket, p: PositionDetails) {
  const pair = marginPair(market.network, p.side, p.instrument);
  const collateral = tokenUsd(p.collateral, market.reserves[pair.collateral]);
  const debt = tokenUsd(p.debt, market.reserves[pair.debt]);
  const equity = collateral - debt;
  const exposure = p.side === "short" ? debt : collateral;
  return {
    equity,
    leverage:
      equity > 0n
        ? Number((exposure * 100n + equity / 2n) / equity)
        : undefined,
    pnl: p.netFundingUsd === undefined ? undefined : equity - p.netFundingUsd,
  };
}

export function marginValue(
  market: MarginMarket,
  positions: PositionDetails[],
) {
  // A Base wstETH/WETH position is visible in both Margin and Looped yield.
  const accounts = new Map(positions.map((p) => [p.account.toLowerCase(), p]));
  const rows = [...accounts.values()].map((position) => ({
    position,
    ...positionValue(market, position),
  }));
  return {
    rows,
    equity: rows.reduce((sum, row) => sum + row.equity, 0n),
  };
}

const dollars = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
});
export function marginDollars(value: bigint | undefined, signed = false) {
  if (value === undefined) return "—";
  const sign = value < 0n ? "−" : value && signed ? "+" : "";
  const magnitude = value < 0n ? -value : value;
  return (
    sign +
    (magnitude && magnitude < USD / 100n
      ? "<$0.01"
      : dollars.format(asDollars(magnitude)))
  );
}
