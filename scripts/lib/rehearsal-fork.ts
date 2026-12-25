/** Verified parent for an isolated SDK or settlement fork. Never send transactions to the parent. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Contract, keccak256 } from "ethers";
import {
  verifyMainnetDeployment,
  type CreationCheck,
} from "../build/mainnet-deployment.ts";
import type { ethereumForkManifest } from "../release/ethereum-fork.ts";
import { connect } from "./deploy-chain.ts";
import { sha256Hex } from "./deploy-plan.ts";
import { verifyDeploymentRoles } from "./deployment-roles.ts";
import { ethereumPlanSha256 } from "./ethereum-creations.ts";
import { assertLocalRpc } from "./local-funding.ts";
import type { deployLocalSealPool } from "./seal-deployment.ts";

type Pool = Awaited<ReturnType<typeof deployLocalSealPool>>;
type Provider = NonNullable<Parameters<typeof verifyMainnetDeployment>[1]>;
type Replica = Pick<
  ReturnType<Provider>,
  "send" | "getCode" | "getBlock" | "call" | "provider"
>;

/** Snapshot the fork at its original verification block, before the hosted run. */
export async function rehearsalFork(
  run: string,
  provider: Provider = connect,
  creations?: CreationCheck,
) {
  const file = await readFile(join(run, "mainnet-config.json"), "utf8");
  const wallet = JSON.parse(file);
  const upstream: string = wallet.rpcUrl;
  assertLocalRpc(upstream);
  const deployment = await verifyMainnetDeployment(
    run,
    provider,
    true,
    "ethereum",
    creations,
  );
  assert.equal(
    sha256Hex(file),
    deployment.records["mainnet-config.json"],
    "Catalog changed during verification",
  );
  assert.ok(deployment.fork);
  assert.equal(
    deployment.planSha256,
    ethereumPlanSha256(deployment.commit),
    "Ethereum deployment profile changed",
  );
  const evidence = await readFile(join(run, "fork-manifest.json"), "utf8");
  const manifest: Awaited<ReturnType<typeof ethereumForkManifest>> =
    JSON.parse(evidence);
  assert.equal(manifest.format, "seal-ethereum-fork-evidence");
  assert.equal(manifest.version, 1);
  assert.equal(manifest.commit, deployment.commit);
  const parent = provider(upstream);
  try {
    assert.deepEqual(
      manifest.deployment,
      deployment,
      "Use the original fork at its verification block before running the wallet",
    );
    const block = deployment.verifiedAt;
    const state = await parent.send("anvil_dumpState", []);
    assert.ok(
      typeof state === "string" && /^0x[0-9a-f]+$/i.test(state),
      "Expected an Anvil state snapshot",
    );
    const end = await parent.getBlock("latest");
    assert.ok(
      end?.number === block.number && end.hash === block.hash,
      "Fork advanced during snapshot",
    );
    const contracts = verifyDeploymentRoles(
      wallet.sealPool,
      new Map(deployment.contracts.map((c) => [c.address, c])),
    );
    const config: Pool["config"] = {
      ...wallet.sealPool,
      ...contracts,
      deploymentBlock: deployment.checkpoint.number,
      fromBlock: deployment.checkpoint.number,
      positions: deployment.positions,
    };
    return {
      origin: deployment.fork,
      state,
      block,
      contracts,
      config,
      pins: deployment.contracts,
      commit: deployment.commit,
      binaries: manifest.binaries,
      manifestSha256: sha256Hex(evidence),
    };
  } finally {
    parent.destroy();
  }
}

export type RehearsalFork = Awaited<ReturnType<typeof rehearsalFork>>;

/** Check the child before any test account is funded. Keep the development
 * signing domain, including for tests which use subsidized batch quotes. */
export async function rehearsalPool(fork: RehearsalFork, rpc: Replica) {
  const chainId = Number(await rpc.send("eth_chainId", []));
  assert.equal(chainId, 31337, "Expected an isolated development chain");
  assert.match(String(await rpc.send("web3_clientVersion", [])), /anvil/i);
  const origin = await rpc.getBlock(fork.origin.number);
  assert.equal(origin?.hash, fork.origin.hash, "Wrong Ethereum fork origin");
  // Restore into this suite's own loopback node. Never write to the source.
  let restored: unknown;
  try {
    restored = await rpc.send("anvil_loadState", [fork.state]);
  } catch {
    throw new Error(
      "Could not restore the Anvil state on the development fork",
    );
  }
  assert.equal(restored, true, "Snapshot restore failed");
  assert.equal(
    Number(await rpc.send("eth_chainId", [])),
    chainId,
    "Snapshot changed the chain ID",
  );
  const { number, hash } = fork.block;
  assert.equal(
    (await rpc.getBlock(number))?.hash,
    hash,
    "Wrong rehearsal block",
  );
  for (const { address, codeHash } of fork.pins) {
    const code = await rpc.getCode(address, number);
    assert.ok(
      code !== "0x" && keccak256(code) === codeHash,
      "Rehearsal runtime mismatch at " + address,
    );
  }
  const pool = new Contract(
    fork.contracts.pool,
    ["function registered(uint256) view returns (bool)"],
    rpc,
  );
  for (const position of fork.config.positions)
    assert.ok(
      await pool.registered(position.id, { blockTag: number }),
      "Rehearsal position missing " + position.id,
    );
  console.log(
    `Rehearsal ${fork.commit}, manifest ${fork.manifestSha256}, pool ${fork.contracts.pool}, block ${number} (${hash}), ${fork.pins.length} runtimes, ${fork.config.positions.length} positions on chain ${chainId}`,
  );
  return { contracts: fork.contracts, config: { ...fork.config, chainId } };
}
