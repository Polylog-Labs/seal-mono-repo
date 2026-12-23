import { ASSETS, isUsdStable, type TokenSymbol } from "./assets";

/** Prefer the dollar pair, even when a deployment lists ETH first. */
export function preferredSwapToken<Symbol extends string>(
  tokens: readonly Symbol[],
  except?: Symbol,
) {
  const choices = tokens.filter((symbol) => symbol !== except);
  return (
    choices.find((symbol) => symbol === "USDC") ??
    choices.find((symbol) => symbol === "USDT") ??
    choices[0] ??
    tokens[0]
  );
}

/** Compare spendable amounts in whole tokens, by USD value as in the asset picker. */
export function defaultSwapPair(
  tokens: readonly TokenSymbol[],
  available: (symbol: TokenSymbol) => number,
  usd: (symbol: TokenSymbol) => number | undefined,
) {
  let source = preferredSwapToken(tokens);
  let bestValue = 0;
  let bestAmount = 0;
  for (const symbol of tokens) {
    const amount = available(symbol);
    if (amount <= 0) continue;
    const value = amount * (usd(symbol) ?? (isUsdStable(symbol) ? 1 : 0));
    // Even without any prices, start on a token the account can sell.
    if (value > bestValue || (bestValue === 0 && amount > bestAmount)) {
      source = symbol;
      bestValue = value;
      bestAmount = amount;
    }
  }
  return { source, destination: preferredSwapToken(tokens, source) };
}

/**
 * A token held plain (idle in SEAL) or yield-bearing (supplied to Aave). Both
 * keep the token's symbol; the yield-bearing one is marked with a sprout.
 * Earning is the default; plain earns nothing but needs no Aave supply.
 */
export type AssetKey = TokenSymbol | `${TokenSymbol}:earning`;

const EARNING = ":earning";

export function assetKey(symbol: TokenSymbol, earning = false): AssetKey {
  return earning ? `${symbol}${EARNING}` : symbol;
}

export function parseAsset(key: string): {
  symbol: TokenSymbol;
  earning: boolean;
} {
  const earning = key.endsWith(EARNING);
  return {
    symbol: (earning ? key.slice(0, -EARNING.length) : key) as TokenSymbol,
    earning,
  };
}

export const assetSymbol = (key: string) => parseAsset(key).symbol;
export const isEarning = (key: string) => key.endsWith(EARNING);

/** Whether a token can be held in its yield-bearing (Aave) version. */
export function canEarn(symbol: TokenSymbol) {
  return ASSETS[symbol]?.mode === "aave";
}
