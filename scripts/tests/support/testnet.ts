/** Synthetic recorded deployment for launcher tests. Never broadcast or install it. */
import { getAddress, toBeHex } from "ethers";
import { sealPositionId } from "../../lib/seal-deployment.ts";

const address = (value: number) => getAddress(toBeHex(value, 20));
export const SYNTHETIC_WETH = address(0xeee);
export const SYNTHETIC_USDC = address(0x200);
const ETH = address(0);

/**
 * A Sepolia deployment of the hash-based pool, its `sealPool` section as `deployLocalSealPool`
 * records it: ETH idle and in Aave, and one token in both modes.
 */
export function syntheticDeployment() {
  const pool = address(0x100);
  const position = (
    token: string,
    symbol: string,
    decimals: number,
    mode: "idle" | "aave",
  ) => ({ id: sealPositionId(token, mode), token, symbol, decimals, mode });
  return {
    version: 1,
    local: false,
    chainId: 11155111,
    rpcUrl: "http://127.0.0.1:8545",
    sealPool: {
      chainId: 11155111,
      pool,
      weth: SYNTHETIC_WETH,
      deploymentBlock: 7,
      positions: [
        position(ETH, "ETH", 18, "idle"),
        position(ETH, "ETH", 18, "aave"),
        position(SYNTHETIC_USDC, "USDC", 6, "idle"),
        position(SYNTHETIC_USDC, "USDC", 6, "aave"),
      ],
    },
  };
}
