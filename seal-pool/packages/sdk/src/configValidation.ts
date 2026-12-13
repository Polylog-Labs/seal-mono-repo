// Subpath import keeps the app entry, which validates configs, off the "ethers" barrel.
import { isAddress } from "ethers/address";

export const SEAL_ETHEREUM_FORK_CHAIN_ID = 31339;

// Dedicated wallet networks for local forks; never aliases for a public RPC.
export const LOCAL_FORK_CHAIN_IDS: Readonly<Record<number, number>> = {
  1: 31337,
  8453: 31338,
};

export function isSupportedLocalFork(
  chainId: number,
  sourceChainId = chainId,
): boolean {
  return (
    Number.isSafeInteger(sourceChainId) &&
    Object.hasOwn(LOCAL_FORK_CHAIN_IDS, sourceChainId) &&
    (chainId === sourceChainId ||
      chainId === LOCAL_FORK_CHAIN_IDS[sourceChainId] ||
      (sourceChainId === 1 && chainId === SEAL_ETHEREUM_FORK_CHAIN_ID))
  );
}

export type NetworkFeeProfile = {
  chainId: bigint;
  model: "ethereum" | "op-stack" | "arbitrum";
  gasPriceOracle?: string;
};

/** Prevent a misconfigured enabled network from silently omitting its data fee. */
export function validateNetworkFeeProfile(
  profile: NetworkFeeProfile,
): asserts profile is NetworkFeeProfile &
  ({ model: "op-stack"; gasPriceOracle: string } | { model: "ethereum" | "arbitrum" }) {
  const required = [8453n, BigInt(LOCAL_FORK_CHAIN_IDS[8453])].includes(
    profile.chainId,
  )
    ? "op-stack"
    : profile.chainId === 42161n
      ? "arbitrum"
      : [1n, BigInt(LOCAL_FORK_CHAIN_IDS[1]), BigInt(SEAL_ETHEREUM_FORK_CHAIN_ID), 11155111n].includes(
            profile.chainId,
          )
        ? "ethereum"
        : undefined;
  if (!required || profile.model !== required)
    throw new Error("Unqualified network fee model");
  if (
    profile.model === "op-stack" &&
    (!profile.gasPriceOracle ||
      !isAddress(profile.gasPriceOracle) ||
      BigInt(profile.gasPriceOracle) === 0n)
  )
    throw new Error("A qualified gas price oracle is required");
  if (profile.model !== "op-stack" && profile.gasPriceOracle !== undefined)
    throw new Error("Unexpected gas price oracle");
}

export interface RpcSafetyPolicy {
  checkpoint: { number: number; hash: string };
  maxHeadAgeSeconds: number;
  maxHeadLagBlocks: number;
  requestTimeoutMs: number;
}

export function validateRpcPolicy(policy: RpcSafetyPolicy) {
  if (
    !policy ||
    !Number.isSafeInteger(policy.checkpoint?.number) ||
    policy.checkpoint.number < 0 ||
    !/^0x[\da-f]{64}$/i.test(policy.checkpoint.hash) ||
    !Number.isSafeInteger(policy.maxHeadAgeSeconds) ||
    policy.maxHeadAgeSeconds < 0 ||
    !Number.isSafeInteger(policy.maxHeadLagBlocks) ||
    policy.maxHeadLagBlocks < 0 ||
    !Number.isSafeInteger(policy.requestTimeoutMs) ||
    policy.requestTimeoutMs < 1
  )
    throw new Error("Invalid RPC continuity policy");
}
