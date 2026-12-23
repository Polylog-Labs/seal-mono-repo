import type { Config } from "../types";
import {
  ASSETS,
  formatAssetUnits,
  isUsdStable,
  type TokenSymbol,
} from "../assets";
import { units } from "../math";
import { defaultSwapPair } from "../swap-asset";

export const DEMO_SYMBOLS: readonly TokenSymbol[] = [
  "USDC",
  "USDT",
  "ETH",
  "WETH",
  "WBTC",
  "wstETH",
  "DAI",
  "EURC",
  "PYUSD",
  "XAUT",
];
/** A token the sandbox lists. */
export type DemoTokenSymbol = TokenSymbol;
// Fixed example prices keep sandbox accounting deterministic. Never used by a live account.
export const DEMO_USD_PRICES: Record<DemoTokenSymbol, bigint> = {
  USDC: 1n,
  USDT: 1n,
  ETH: 1620n,
  WETH: 1620n,
  WBTC: 100000n,
  wstETH: 1944n,
  DAI: 1n,
  EURC: 1n,
  PYUSD: 1n,
  XAUT: 2600n,
};
export function demoUnit(symbol: DemoTokenSymbol) {
  return 10n ** BigInt(ASSETS[symbol].decimals);
}
export function demoAmountLimit(symbol: DemoTokenSymbol) {
  return 1_000_000n * demoUnit(symbol);
}
export function demoUnits(value: bigint, symbol: DemoTokenSymbol) {
  return units(value, ASSETS[symbol].decimals);
}
export function demoValue(value: bigint, symbol: DemoTokenSymbol) {
  return demoUnits(value, symbol) * Number(DEMO_USD_PRICES[symbol]);
}
export function demoSwapPair(
  tokens: readonly DemoTokenSymbol[],
  balances?: Record<DemoTokenSymbol, bigint>,
) {
  return defaultSwapPair(
    tokens,
    (symbol) => demoUnits(balances?.[symbol] ?? 0n, symbol),
    (symbol) => Number(DEMO_USD_PRICES[symbol]),
  );
}
export function demoFormat(value: bigint, symbol: DemoTokenSymbol) {
  return formatAssetUnits(demoUnits(value, symbol), symbol);
}
export function demoPairs(
  chainId: number,
): readonly (readonly [DemoTokenSymbol, DemoTokenSymbol])[] {
  const tokens: readonly DemoTokenSymbol[] =
    chainId === 8453 ? ["USDC", "ETH", "WETH", "wstETH"] : DEMO_SYMBOLS;
  return tokens.flatMap((from, index) =>
    tokens
      .slice(index + 1)
      // ETH trades through WETH's markets, so the two have no market between them.
      .filter((to) => !(from === "ETH" && to === "WETH"))
      .map((to) => [from, to] as const),
  );
}
/**
 * The sandbox's tokens with ETH beside WETH. ETH has no contract: its rate and swap quotes are
 * WETH's, so it carries WETH's address, which a saved configuration may list only once.
 */
export function withDemoEth(config: Config): Config {
  const weth = config.tokens.findIndex((token) => token.symbol === "WETH");
  if (weth < 0 || config.tokens.some((token) => token.symbol === "ETH"))
    return config;
  const tokens = [...config.tokens];
  tokens.splice(weth, 0, { ...config.tokens[weth], symbol: "ETH" });
  return { ...config, tokens };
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
