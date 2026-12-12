import type * as providers from "ethers";
import { assetMode } from "./assets";
import { Interface, dataSlice } from "ethers";
import type { Config, TokenConfig } from "./types";

const RESERVE = new Interface([
  "function getReserveData(address) view returns (uint256[15])",
]);

// Rate-read failures must never prevent note recovery or an ordinary exit.
export async function readYieldApr(
  provider: providers.JsonRpcProvider,
  config: Config,
  token: TokenConfig,
  block: number,
): Promise<number | null> {
  if (assetMode(token) === "idle") return 0;
  // A hash-based position earns its Aave reserve's supply rate, read from Aave itself.
  const aave = config.sealPool?.aavePool;
  if (!aave) return null;
  try {
    const asset =
      BigInt(token.address) === 0n ? config.sealPool!.weth : token.address;
    const data = await provider.call({
      to: aave,
      data: RESERVE.encodeFunctionData("getReserveData", [asset]),
      blockTag: block,
    });
    // `currentLiquidityRate` (ray) is the reserve data's third word.
    const ray = BigInt(dataSlice(data, 64, 96));
    const apr = Number(ray) / 1e27;
    return Number.isFinite(apr) && apr >= 0 ? apr : null;
  } catch {
    return null;
  }
}
