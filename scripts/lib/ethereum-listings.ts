import assert from "node:assert/strict";
import { Contract, type JsonRpcProvider, getAddress, keccak256 } from "ethers";
import ethereum from "../../seal-pool/packages/contracts/deployments/profiles/ethereum.json" with { type: "json" };
import poolAbi from "../../seal-pool/packages/sdk/src/abi/SealPool.json" with { type: "json" };
import { type ManagerCall, transactionBuilderBatch } from "./deploy-plan.ts";
import { assertListingCodeHashes } from "./listing-code-hash.ts";
import {
  type SealPosition,
  sealListings,
  sealPositions,
  verifyEthereumPoolManager,
} from "./seal-deployment.ts";

export const ethereumWeth = ethereum.assets.find(
  (asset) => asset.symbol === "WETH",
)!.address;

/** The positions selected by the Ethereum profile, including native ETH in WETH's modes. */
export function ethereumLaunchPositions() {
  return launchPositions(ethereum.assets, ethereumWeth);
}

export function launchPositions(
  profileAssets: {
    symbol: string;
    address: string;
    decimals: number;
    modes: string[];
  }[],
  weth: string,
) {
  const assets = profileAssets.map((asset) => ({
    ...asset,
    modes: asset.modes.map((mode) => {
      assert.ok(
        mode === "idle" || mode === "aave",
        `Unknown launch mode for ${asset.symbol}`,
      );
      return mode;
    }),
  }));
  const positions = sealPositions(sealListings(assets, weth));
  for (const { token, symbol, mode } of positions) {
    if (mode === "aave")
      assert.ok(
        positions.some((p) => p.token === token && p.mode === "idle"),
        `Missing idle launch position for ${symbol}`,
      );
  }
  return positions;
}

/** Read the reviewed pool and produce the Safe's unsigned launch calls at one block. */
export async function ethereumListingBatch(
  rpc: JsonRpcProvider,
  deployment: {
    chainId: number;
    pool: string;
    poolManager: string;
    codeHashes: Record<string, string>;
  },
  pendingOnly = false,
) {
  const chainId = Number(BigInt(await rpc.send("eth_chainId", [])));
  assert.equal(chainId, 1, "Launch listings require Ethereum chain ID 1");
  const blockTag = await rpc.getBlockNumber();
  assert.equal(
    deployment.chainId,
    chainId,
    "Deployment record is for a different chain",
  );
  const to = getAddress(deployment.pool);
  const code = await rpc.getCode(to, blockTag);
  assert.notEqual(code, "0x", "Pool has no code");
  assert.equal(
    keccak256(code),
    deployment.codeHashes[to],
    "Pool runtime differs from the deployment record",
  );
  const pool = new Contract(to, poolAbi, rpc);
  const safe = await pool.POOL_MANAGER({ blockTag });
  assert.equal(
    safe,
    getAddress(deployment.poolManager),
    "Pool manager differs from the deployment record",
  );
  await verifyEthereumPoolManager(rpc, safe, blockTag);
  assert.equal(await pool.weth({ blockTag }), getAddress(ethereumWeth));
  assert.equal(
    await pool.aavePool({ blockTag }),
    getAddress(ethereum.aavePool),
  );
  await assertListingCodeHashes(rpc, ethereum, ethereum.assets, blockTag);
  const positions = ethereumLaunchPositions();
  const pending: SealPosition[] = [];
  for (const position of positions) {
    const { id, mode, symbol } = position;
    const registered = await pool.registered(id, { blockTag });
    if (pendingOnly && registered) continue;
    assert.equal(registered, false, `${symbol} ${mode} is already listed`);
    pending.push(position);
  }
  return listingFile(to, safe, pending);
}

/** The inactive deployment record always carries the complete reviewed batch. */
export function listingFile(
  to: string,
  safe: string,
  positions: readonly SealPosition[],
  chainId: 1 | 8453 = 1,
) {
  const calls: ManagerCall[] = positions.map(({ token, mode }) => ({
    to,
    method: "registerPosition",
    inputs: [
      { name: "token", type: "address" },
      { name: "mode", type: "uint256" },
    ],
    values: { token, mode: mode === "idle" ? "0" : "1" },
  }));
  return transactionBuilderBatch({
    chainId,
    safe,
    calls,
    name: "SEAL launch positions",
    description:
      chainId === 1
        ? "Register the Ethereum profile's launch positions and open deposits."
        : "Register the Base profile's launch positions and open deposits.",
  });
}
