/** A read-only comparison for the Safe signers, before or after activation.
 * Read the public candidate and optional launch file. Never open the signing journal. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  Contract,
  Interface,
  dataLength,
  getAddress,
  isHexString,
  keccak256,
  type JsonRpcProvider,
  type Log,
} from "ethers";
import poolAbi from "../../seal-pool/packages/sdk/src/abi/SealPool.json" with { type: "json" };
import {
  connect,
  detectTarget,
  isLoopback,
  retry,
} from "../lib/deploy-chain.ts";
import { sha256Hex } from "../lib/deploy-plan.ts";
import {
  productionProfile,
  verifyProductionNetwork,
  type NetworkName,
} from "../lib/production-profile.ts";
import { verifyEthereumVerifierWiring } from "../lib/ethereum-verifiers.ts";
import type { deploySealPool } from "../lib/seal-deployment.ts";
import {
  checkLaunch,
  launchNonce,
  type LaunchFile,
  type Registration,
} from "./ethereum-activation.ts";
import {
  checkCreations,
  checkInventory,
  type Receipts,
} from "./ethereum-creations.ts";

const ethereum = productionProfile("ethereum");
export type Candidate = {
  config: Awaited<ReturnType<typeof deploySealPool>>["config"];
  receipts: Receipts;
  release: {
    commit: string;
    target: string;
    planSha256: string;
    chainId: number;
    poolManager: string;
    deployer?: string;
    dependencyCount: number;
    creationCount: number;
    positions: number;
  };
};

export function candidateInventory(
  candidate: Candidate,
  target: string,
  network = ethereum,
) {
  const { poolManager: manager, dependencies, positions, profile } = network;
  const { config, receipts, release } = candidate;
  assert.match(release.commit, /^[a-f0-9]{40}$/);
  assert.equal(release.target, target, "Different deployment target");
  assert.equal(
    release.planSha256,
    network.planSha256(release.commit),
    "Different deployment plan",
  );
  if (target === network.network) {
    assert.equal(
      release.deployer,
      network.deployer,
      "Release deployer mismatch",
    );
    assert.equal(
      getAddress(receipts.deployer),
      network.deployer,
      "Receipt deployer mismatch",
    );
  }
  assert.equal(release.dependencyCount, dependencies.length);
  assert.equal(
    release.creationCount,
    Object.keys(network.creationCodeHashes).length,
  );
  assert.equal(release.positions, positions.length);
  for (const record of [config, receipts, release])
    assert.equal(record.chainId, network.chainId);
  for (const record of [config, release])
    assert.equal(getAddress(record.poolManager), manager);
  assert.equal(getAddress(config.weth), network.weth);
  assert.equal(getAddress(config.aavePool), getAddress(profile.aavePool));
  assert.deepEqual(
    config.positions,
    [],
    "Expected the original inactive deployment record",
  );
  const { byName, roles } = checkInventory(receipts, config);
  assert.equal(config.deploymentBlock, byName.get("SealPool")!.block);
  assert.equal(config.fromBlock, config.deploymentBlock);
  assert.deepEqual(
    config.codeHashes,
    Object.fromEntries(
      receipts.contracts.map((row) => [row.address, row.codeHash]),
    ),
    "Runtime inventory mismatch",
  );
  return { byName, roles };
}

type Anchor = { number: number; hash: string };

export async function anchor(
  rpc: JsonRpcProvider,
  tag: number | "latest" | "finalized",
): Promise<Anchor> {
  const block = await retry(() => rpc.getBlock(tag));
  assert.ok(
    block &&
      Number.isSafeInteger(block.number) &&
      block.number > 0 &&
      isHexString(block.hash, 32) &&
      (typeof tag !== "number" || tag === block.number),
    "Invalid verification anchor",
  );
  return { number: block.number, hash: block.hash };
}

export function commonBlock(heads: Anchor[], block?: number) {
  assert.ok(heads.length);
  const limit = Math.min(...heads.map((h) => h.number));
  const height = block ?? limit;
  assert.ok(
    Number.isSafeInteger(height) && height > 0 && height <= limit,
    "Block outside finalized history",
  );
  return height;
}

const seal = new Interface(poolAbi);
const registered = seal.getEvent("PositionRegistered")!;
export function listedPosition(
  log: Pick<Log, "data" | "topics">,
  approved = ethereum.positions,
) {
  assert.ok(
    log.topics.length === 3 && isHexString(log.data, 32),
    "Malformed registration",
  );
  const fields = seal.decodeEventLog(registered, log.data, log.topics);
  const expected = approved.find((p) => BigInt(p.id) === fields.positionId);
  assert.ok(
    expected &&
      getAddress(expected.token) === fields.token &&
      fields.mode === (expected.mode === "aave" ? 1n : 0n),
    "Unreviewed position",
  );
  return expected;
}

// Query the full range, including unexpected positions. Each listing is permanent.
async function registrations(
  rpc: JsonRpcProvider,
  pool: string,
  start: number,
  height: number,
  active: boolean,
  approved = ethereum.positions,
) {
  const result: Registration[] = [];
  for (let from = start; from <= height; from += 1000) {
    const to = Math.min(from + 999, height);
    const logs = await retry(() =>
      rpc.getLogs({
        address: pool,
        topics: [registered.topicHash],
        fromBlock: from,
        toBlock: to,
      }),
    );
    for (const log of logs) {
      assert.ok(
        !log.removed &&
          log.address === pool &&
          log.blockNumber >= from &&
          log.blockNumber <= to,
        "Wrong activation log",
      );
      const expected = listedPosition(log, approved);
      const receipt = await retry(() =>
        rpc.getTransactionReceipt(log.transactionHash),
      );
      const included = receipt?.logs.find((item) => item.index === log.index);
      const block = await retry(() => rpc.getBlock(log.blockNumber));
      assert.ok(
        receipt?.status === 1 &&
          receipt.hash === log.transactionHash &&
          receipt.blockNumber === log.blockNumber &&
          receipt.blockHash === log.blockHash &&
          receipt.index === log.transactionIndex &&
          block?.number === log.blockNumber &&
          block.hash === log.blockHash &&
          block.transactions[log.transactionIndex] === log.transactionHash &&
          included?.address === pool &&
          included.data === log.data,
        "Unconfirmed activation log",
      );
      assert.deepEqual(included.topics, log.topics);
      result.push({
        id: expected.id,
        transaction: log.transactionHash,
        block: log.blockNumber,
        blockHash: log.blockHash,
      });
    }
  }
  assert.deepEqual(
    result.map((row) => row.id).sort(),
    active ? approved.map((p) => p.id).sort() : [],
    "Unexpected registered positions",
  );
  return result.sort((a, b) => a.id.localeCompare(b.id));
}

export async function inspectCandidate(
  rpc: JsonRpcProvider,
  candidate: Candidate,
  target: string,
  block: Anchor,
  active: boolean,
  batch?: LaunchFile,
  network = ethereum,
) {
  const { poolManager: manager, dependencies, positions, profile } = network;
  const { byName, roles } = candidateInventory(candidate, target, network);
  const { number: height } = block;
  const transactions = await checkCreations(
    rpc,
    candidate.receipts,
    byName,
    height,
    network,
  );
  for (const row of byName.values()) {
    const code = await retry(() => rpc.getCode(row.address, height));
    assert.ok(
      code !== "0x" &&
        dataLength(code) === row.runtimeBytes &&
        keccak256(code) === row.codeHash,
      "Different deployed runtime",
    );
  }
  await verifyProductionNetwork(rpc, network, height);
  await verifyEthereumVerifierWiring(
    rpc,
    height,
    roles.pool,
    candidate.receipts.contracts,
  );
  const at = { blockTag: height };
  const safe = new Contract(
    manager,
    [
      "function getOwners() view returns(address[])",
      "function getThreshold() view returns(uint256)",
    ],
    rpc,
  );
  const owners = Array.from<string>(await safe.getOwners(at))
    .map((owner) => getAddress(owner))
    .sort();
  const threshold = Number(await safe.getThreshold(at));
  assert.ok(
    new Set(owners).size === owners.length &&
      threshold >= profile.deployment.safe.minThreshold &&
      threshold <= owners.length,
    "Invalid manager quorum",
  );
  const pool = new Contract(roles.pool, poolAbi, rpc);
  assert.equal(await pool.POOL_MANAGER(at), manager);
  assert.equal(await pool.weth(at), network.weth);
  assert.equal(await pool.aavePool(at), getAddress(profile.aavePool));
  const adapter = new Contract(
    roles.intentAdapter,
    ["function feeBps() view returns(uint16)"],
    rpc,
  );
  assert.equal(await adapter.feeBps(at), 0n, "Unexpected intent fee");
  for (const position of positions)
    assert.equal(
      await pool.registered(position.id, at),
      active,
      "Unexpected listing state",
    );
  const events = await registrations(
    rpc,
    roles.pool,
    candidate.config.deploymentBlock,
    height,
    active,
    positions,
  );
  for (const asset of profile.assets.filter((asset) =>
    asset.modes.includes("aave"),
  )) {
    assert.ok(asset.aToken);
    if (active)
      assert.equal(
        await pool.aTokenOf(asset.address, at),
        getAddress(asset.aToken),
        "Cached reserve mismatch",
      );
  }
  const launch =
    batch &&
    (await checkLaunch(rpc, height, roles.pool, batch, events, network));
  assert.deepEqual(
    await anchor(rpc, height),
    block,
    "Verification block changed",
  );
  return {
    block,
    pool: roles.pool,
    deployer: getAddress(candidate.receipts.deployer),
    manager,
    owners,
    threshold,
    transactions,
    contracts: byName.size,
    dependencies: dependencies.length,
    positions,
    events,
    launch,
  };
}

export function endpoints(
  rehearsal: boolean,
  primary?: string,
  second?: string,
) {
  assert.ok(primary, "Set the primary network RPC");
  if (rehearsal) {
    assert.ok(isLoopback(primary), "Rehearsal requires loopback Anvil");
    return [primary];
  }
  assert.ok(second, "Set the secondary network RPC");
  const urls = [primary, second].map((url) => new URL(url));
  assert.ok(
    urls.every(
      (url) =>
        url.protocol === "https:" &&
        !url.hostname.endsWith(".") &&
        !isLoopback(url.href),
    ) && urls[0].hostname !== urls[1].hostname,
    "Choose two different public HTTPS providers",
  );
  return [primary, second];
}

async function main(name: NetworkName, checking: (step: string) => void) {
  const { values } = parseArgs({
    options: {
      candidate: { type: "string" },
      launch: { type: "string" },
      nonce: { type: "string" },
      block: { type: "string" },
      activated: { type: "boolean" },
      rehearsal: { type: "boolean" },
    },
  });
  assert.ok(values.candidate, "Supply --candidate PATH");
  const rehearsal = Boolean(values.rehearsal);
  const active = Boolean(values.activated);
  const nonce = launchNonce(active, values.launch, values.nonce);
  if (rehearsal && values.block !== undefined)
    throw new Error("Rehearsals only check the current head");
  checking("selecting the deployment profile and manager");
  const network = productionProfile(name);
  checking("reading the original deployment candidate");
  const bytes = await readFile(resolve(values.candidate));
  const candidate: Candidate = JSON.parse(bytes.toString());
  checking("reading the public Safe launch file");
  const batch = values.launch
    ? { bytes: await readFile(resolve(values.launch)), nonce }
    : undefined;
  checking("selecting the deployment RPC providers");
  const urls = endpoints(
    rehearsal,
    process.env[network.profile.rpcEnvironment],
    name === "base"
      ? process.env.BASE_SECONDARY_RPC
      : process.env.ETHEREUM_SECONDARY_RPC,
  );
  const providers = urls.map((url) =>
    connect(url, network.chainId, rehearsal ? 12_000 : 30_000),
  );
  try {
    checking("verifying the network and deployment target");
    const targets = await Promise.all(
      providers.map((rpc, i) => detectTarget(rpc, urls[i])),
    );
    assert.ok(
      targets.every(
        (target) =>
          target.chainId === network.chainId &&
          target.kind === (rehearsal ? "fork" : "live"),
      ),
      "Wrong network",
    );
    const target =
      targets[0].kind === "fork" ? "fork-" + targets[0].forkBlockHash : name;
    checking("selecting the common verification block");
    const heads = await Promise.all(
      providers.map((rpc) => anchor(rpc, rehearsal ? "latest" : "finalized")),
    );
    const height = commonBlock(
      heads,
      values.block === undefined ? undefined : Number(values.block),
    );
    const block = await anchor(providers[0], height);
    assert.ok(
      heads.every((h) => h.number > height || h.hash === block.hash),
      "Finalized block disagreement",
    );
    checking("comparing the candidate and requested listing state");
    const result = await inspectCandidate(
      providers[0],
      candidate,
      target,
      block,
      active,
      batch,
      network,
    );
    checking("cross-checking the result with the second provider");
    for (const peer of providers.slice(1))
      assert.deepEqual(
        await inspectCandidate(
          peer,
          candidate,
          target,
          block,
          active,
          batch,
          network,
        ),
        result,
        "Provider disagreement",
      );
    console.log(
      JSON.stringify(
        {
          target,
          phase: active ? "activated" : "unlisted",
          providers: providers.length,
          finalized: !rehearsal,
          candidateSha256: sha256Hex(bytes),
          commit: candidate.release.commit,
          planSha256: candidate.release.planSha256,
          ...result,
        },
        null,
        2,
      ),
    );
  } finally {
    for (const rpc of providers) rpc.destroy();
  }
}
export async function compareCandidate(network: NetworkName) {
  // Only print local stage names. RPC and parser errors can contain credentials or file data.
  let stage = "parsing options (use --block only for live checks)";
  await main(network, (name) => {
    stage = name;
  }).catch(() => {
    console.error(
      (network === "base" ? "Base" : "Ethereum") +
        " deployment comparison failed while " +
        stage,
    );
    process.exitCode = 1;
  });
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename)
  await compareCandidate("ethereum");
