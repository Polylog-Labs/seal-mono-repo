import deployment from "./sepolia-config.json" with { type: "json" };
import { validateConfig } from "../src/config";
import type { Config } from "../src/types";

export function forkDeployment(input: unknown) {
  const config = validateConfig(input);
  const { sealPool, walletDeployment, rpcPolicy, rpcFallbacks } = config;
  if (
    !sealPool?.aavePool ||
    !walletDeployment?.depositAddresses ||
    !rpcPolicy ||
    !rpcFallbacks
  )
    throw new Error("Incomplete Sepolia browser fixture");

  return {
    ...config,
    sealPool: { ...sealPool, aavePool: sealPool.aavePool },
    walletDeployment: {
      ...walletDeployment,
      depositAddresses: walletDeployment.depositAddresses,
    },
    rpcPolicy,
    rpcFallbacks,
  } satisfies Config;
}

export default forkDeployment(deployment);
