import { ZeroAddress } from "ethers";
import { tokenAmountText } from "./token-amount";
import type { Config } from "./types";
import type { PositionMarkets } from "./use-position-markets";

/** Group only the pool's idle wrapper with native ETH in the public summary.
 * The native Aave position already accounts for the WETH it supplies. Keep any
 * additional idle WETH in its own units, outside the ETH balance and yield. */
export function poolAssetGroups(config: Config, markets: PositionMarkets) {
  const { tokens, sealPool } = config;
  const native = tokens.find(
    (token) => token.symbol === "ETH" && token.address === ZeroAddress,
  );
  const wrapped =
    native &&
    tokens.find(
      (token) =>
        token.symbol === "WETH" &&
        token.address.toLowerCase() === sealPool?.weth?.toLowerCase() &&
        token.mode === "idle" &&
        !sealPool.positions.some(
          (p) => p.symbol === "WETH" && p.mode === "aave",
        ),
    );
  const idle = wrapped && markets.vaults[wrapped.vault]?.assets;
  return tokens
    .filter((token) => token !== wrapped)
    .map((token) => ({
      token,
      idleWeth:
        token === native && wrapped && idle
          ? tokenAmountText(idle, wrapped.decimals, wrapped.symbol, "down")
          : undefined,
    }));
}
