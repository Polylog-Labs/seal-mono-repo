import { ASSETS, type TokenSymbol } from "./assets";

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
