import type { Config } from "../types";
import {
  ASSETS,
  formatAssetUnits,
  isUsdStable,
  type TokenSymbol,
} from "../assets";
import { units } from "../math";

export const DEMO_SYMBOLS: readonly TokenSymbol[] = [
  "USDC",
  "USDT",
  "WETH",
  "WBTC",
  "wstETH",
  "DAI",
  "EURC",
  "PYUSD",
  "XAUT",
];
/**
 * A token the sandbox may be asked about. It lists `DEMO_SYMBOLS` only; ETH (the hash-based pool's
 * own asset) is priced as WETH and never listed.
 */
export type DemoTokenSymbol = TokenSymbol;
// Fixed example prices keep sandbox accounting deterministic. Never used by a live account.
export const DEMO_USD_PRICES: Record<DemoTokenSymbol, bigint> = {
  USDC: 1n,
  USDT: 1n,
  ETH: 3500n,
  WETH: 3500n,
  WBTC: 100000n,
  wstETH: 4200n,
  DAI: 1n,
  EURC: 1n,
  PYUSD: 1n,
  XAUT: 2600n,
};
export function demoUnit(symbol: DemoTokenSymbol) {
  return 10n ** BigInt(ASSETS[symbol].decimals);
}
export function demoUnits(value: bigint, symbol: DemoTokenSymbol) {
  return units(value, ASSETS[symbol].decimals);
}
export function demoValue(value: bigint, symbol: DemoTokenSymbol) {
  return demoUnits(value, symbol) * Number(DEMO_USD_PRICES[symbol]);
}
export function demoFormat(value: bigint, symbol: DemoTokenSymbol) {
  return formatAssetUnits(demoUnits(value, symbol), symbol);
}
export function demoPairs(
  chainId: number,
): readonly (readonly [DemoTokenSymbol, DemoTokenSymbol])[] {
  const tokens: readonly DemoTokenSymbol[] =
    chainId === 8453 ? ["USDC", "WETH", "wstETH"] : DEMO_SYMBOLS;
  return tokens.flatMap((from, index) =>
    tokens.slice(index + 1).map((to) => [from, to] as const),
  );
}
export function demoSwapFees(
  token: DemoTokenSymbol,
  to: DemoTokenSymbol,
  amount: bigint,
  config?: Config,
) {
  const stable = config
    ? [token, to].every(
        (symbol) => config.tokens.find((t) => t.symbol === symbol)?.stablecoin,
      )
    : [token, to].every((symbol) => symbol === "USDC" || symbol === "USDT");
  const bps =
    (stable
      ? config?.protocolFees?.stableSwapBps
      : config?.protocolFees?.otherSwapBps) ?? 0;
  const fee = (amount * BigInt(bps)) / 10000n;
  return { fee, bps, debit: amount + fee };
}

export function demoLabel(value: bigint, symbol: DemoTokenSymbol) {
  return demoFormat(value, symbol) + (isUsdStable(symbol) ? ` ${symbol}` : "");
}
