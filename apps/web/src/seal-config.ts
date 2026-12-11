import { toBeHex } from "ethers";
import type { Config, TokenConfig } from "./types";
import type { TokenSymbol } from "./assets";

/**
 * The deployment as the app's screens read it on the hash-based pool: its pool, its positions
 * (each with its token as `underlying`, the zero address for ETH) and its adapters, where the
 * screens look for them.
 */
export function sealAppConfig(config: Config): Config {
  const seal = config.sealPool;
  if (!seal) return config;
  return {
    ...config,
    pool: seal.pool,
    walletDeployment: {
      fromBlock: seal.deploymentBlock,
      mockMarkets: config.walletDeployment?.mockMarkets,
      positions: seal.positions.map((p) => ({
        ...p,
        id: toBeHex(p.id, 32),
        underlying: p.token,
      })),
      intents: seal.intentAdapter,
      rfq: seal.rfqAdapter,
      depositAdapter: seal.depositAdapter,
      depositAddresses: seal.depositAddressFactory,
    },
    // One entry per token the pool lists, in its order: the asset lists and pickers read these.
    tokens: seal.positions
      .filter(
        (p, index) =>
          seal.positions.findIndex((q) => q.symbol === p.symbol) === index,
      )
      .map(
        (p): TokenConfig => ({
          symbol: p.symbol as TokenSymbol,
          mode: p.mode,
          stablecoin: ["USDC", "USDT", "DAI", "PYUSD"].includes(p.symbol),
          address: p.token,
          pool: seal.pool,
          vault: toBeHex(p.id, 32),
          decimals: p.decimals,
          scope: "0",
          deploymentBlock: seal.deploymentBlock,
        }),
      ),
    // Wallets read payment memos from the relayer's memo store, payments to an address
    // included (their memo carries the claim's opening), so the relayer delivers every payment.
    transferDelivery:
      config.relayerUrl &&
      config.recoveryMode === "local" &&
      config.relayerTransport === "private-queue"
        ? ("relayer" as const)
        : undefined,
  };
}
