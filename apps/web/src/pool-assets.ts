import { ZeroAddress } from "ethers";
import { tokenAmountText } from "./token-amount";
import type { Config } from "./types";
import type { PositionMarkets } from "./use-position-markets";

/** A separate idle wrapper only where the pool also accepts native ETH. */
export function idleWethToken({ tokens, sealPool }: Config) {
  const native = tokens.some(
    (token) => token.symbol === "ETH" && token.address === ZeroAddress,
  );
  if (!native) return undefined;
  return tokens.find(
    (token) =>
      token.symbol === "WETH" &&
      token.address.toLowerCase() === sealPool?.weth?.toLowerCase() &&
      token.mode === "idle" &&
      !sealPool.positions.some((p) => p.symbol === "WETH" && p.mode === "aave"),
  );
}

/** The native Aave position already accounts for the WETH it supplies. Keep any
 * additional idle WETH in its own units, outside the ETH balance and yield. */
export function poolAssetGroups(config: Config, markets: PositionMarkets) {
  const wrapped = idleWethToken(config);
  const idle = wrapped && markets.vaults[wrapped.vault]?.assets;
  return config.tokens
    .filter((token) => token !== wrapped)
    .map((token) => ({
      token,
      idleWeth:
        token.symbol === "ETH" && wrapped && idle
          ? tokenAmountText(idle, wrapped.decimals, wrapped.symbol, "down")
          : undefined,
    }));
}
