/** The two production targets use the same pinned proof system and different custody contracts. */
import assert from "node:assert/strict";
import {
  Contract,
  getAddress,
  type JsonRpcProvider,
  ZeroAddress,
} from "ethers";
import base from "../../seal-pool/packages/contracts/deployments/profiles/base.json" with { type: "json" };
import ethereum from "../../seal-pool/packages/contracts/deployments/profiles/ethereum.json" with { type: "json" };
import {
  dependencyProblems,
  mapLimit,
  retry,
  safeProblems,
} from "./deploy-chain.ts";
import { sha256Hex } from "./deploy-plan.ts";
import { ethereumPlanSha256 } from "./ethereum-creations.ts";
import { listingCodeHash } from "./listing-code-hash.ts";
import { launchPositions } from "./ethereum-listings.ts";

export type NetworkName = "base" | "ethereum";

export function productionProfile(network: NetworkName) {
  assert.ok(
    network === "base" || network === "ethereum",
    "Unknown deployment network",
  );
  const isBase = network === "base";
  const profile = isBase ? base : ethereum;
  const poolManager = getAddress(profile.authorities.poolManager);
  const deployer = getAddress(profile.authorities.deployer);
  assert.notEqual(poolManager, ZeroAddress, "A pool manager Safe is required");
  assert.notEqual(deployer, ZeroAddress, "A production deployer is required");
  assert.notEqual(
    deployer,
    poolManager,
    "The deployer must differ from the Safe",
  );
  const chainId = isBase ? (8453 as const) : (1 as const);
  assert.equal(profile.chainId, chainId);
  const weth = getAddress(
    profile.assets.find((a) => a.symbol === "WETH")!.address,
  );
  const dependencies = Object.entries(
    profile.deployment.codeHashes.contracts,
  ).map(([address, pin]) => ({ address, ...pin }));
  // Refuse an unpinned asset or external contract even if the RPC reports working getters.
  for (const asset of profile.assets) listingCodeHash(profile, asset);
  const required = [
    profile.aavePool,
    ...profile.assets
      .filter((asset) => asset.modes.includes("aave"))
      .map((asset) => asset.aToken!),
    ...(isBase ? [base.gasPriceOracle] : []),
  ];
  for (const address of required)
    assert.ok(
      dependencies.some(
        (pin) => getAddress(pin.address) === getAddress(address),
      ),
      "Missing dependency pin for " + address,
    );
  const positions = launchPositions(profile.assets, weth);
  assert.equal(
    new Set(positions.map((p) => p.id)).size,
    positions.length,
    "Duplicate launch position",
  );
  return {
    network,
    chainId,
    profile,
    creationCodeHashes: ethereum.deployment.creationCodeHashes,
    poolManager,
    deployer,
    weth,
    positions,
    dependencies,
    aavePool: getAddress(profile.aavePool),
    gasPriceOracle: isBase ? base.gasPriceOracle : undefined,
    maxGwei: isBase ? "0.01" : "0.3",
    endpoint: process.env[profile.rpcEnvironment] || profile.publicRpc,
    // Preserve the chain-1 digest used by the independent candidate and wallet checks.
    planSha256: (commit: string) =>
      isBase
        ? sha256Hex(
            commit +
              JSON.stringify({
                base,
                creations: ethereum.deployment.creationCodeHashes,
              }),
          )
        : ethereumPlanSha256(commit),
  };
}
export type ProductionProfile = ReturnType<typeof productionProfile>;

/** The manager Safe's policy at one block: the pinned proxy, singleton and
 * version, no modules or guards, a pinned fallback handler, and enough owners
 * for a threshold at or above the minimum. On Base the Safe may use the pinned
 * L2 singleton. */
export async function verifyManagerSafe(
  rpc: JsonRpcProvider,
  target: Pick<ProductionProfile, "profile" | "chainId" | "poolManager">,
  blockTag: number,
) {
  const { profile, chainId, poolManager } = target;
  let safe = profile.deployment.safe;
  if (chainId === 8453) {
    const singleton = getAddress(
      "0x" +
        (await retry(() => rpc.getStorage(poolManager, 0, blockTag))).slice(
          -40,
        ),
    );
    const l2 = base.deployment.safeL2;
    if (singleton === getAddress(l2.address))
      safe = { ...safe, singleton, singletonCodeHash: l2.codeHash };
  }
  const problems = await safeProblems(rpc, poolManager, safe, blockTag);
  assert.deepEqual(
    problems,
    [],
    "Pool manager Safe failed verification: " + problems.join(", "),
  );
}

/** All reads use one block. Recheck the external dependencies after a long wait. */
export async function verifyProductionNetwork(
  rpc: JsonRpcProvider,
  target: ProductionProfile,
  blockTag: number,
) {
  const { profile, chainId, dependencies, aavePool } = target;
  assert.equal(
    BigInt(await retry(() => rpc.send("eth_chainId", []))),
    BigInt(chainId),
    "Wrong deployment chain",
  );
  assert.ok(
    blockTag >= profile.forkBlock,
    "Head predates the network checkpoint",
  );
  const reference = await retry(() => rpc.getBlock(profile.forkBlock));
  assert.equal(
    reference?.hash,
    profile.forkBlockHash,
    "Deployment chain checkpoint mismatch",
  );
  const issues = await dependencyProblems(rpc, dependencies, blockTag);
  assert.deepEqual(
    issues,
    [],
    "External dependency mismatch: " + issues.join(", "),
  );
  await verifyManagerSafe(rpc, target, blockTag);
  const aave = new Contract(
    aavePool,
    [
      "function getReserveData(address) view returns (uint256,uint128,uint128,uint128,uint128,uint128,uint40,uint16,address,address,address,address,uint128,uint128,uint128)",
    ],
    rpc,
  );
  await mapLimit([...profile.assets], 3, async (asset) => {
    const token = new Contract(
      asset.address,
      ["function decimals() view returns (uint8)"],
      rpc,
    );
    assert.equal(
      Number(await retry(() => token.decimals({ blockTag }))),
      asset.decimals,
      asset.symbol + " decimals changed",
    );
    if (!asset.modes.includes("aave")) return;
    const reserve = await retry(() =>
      aave.getReserveData(asset.address, { blockTag }),
    );
    assert.equal(
      reserve[8],
      getAddress(asset.aToken!),
      asset.symbol + " reserve changed",
    );
  });
}
