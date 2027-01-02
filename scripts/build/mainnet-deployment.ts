// The hosted wallet and relayer use the same reviewed run. Verify its public records before bundling.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  Contract,
  type ContractRunner,
  getAddress,
  getCreateAddress,
  keccak256,
  ZeroAddress,
} from "ethers";
import poolAbi from "../../seal-pool/packages/sdk/src/abi/SealPool.json" with { type: "json" };
import intentAbi from "../../seal-pool/packages/sdk/src/abi/IntentAdapter.json" with { type: "json" };
import {
  productionProfile,
  type NetworkName,
  type ProductionProfile,
} from "../lib/production-profile.ts";
import {
  marginLayout,
  marginPins,
  verifyMarginDependencies,
} from "../lib/margin-deployment.ts";
import type { MarginDeployment } from "../../apps/shared/margin-markets.ts";
import type { SealJournalEntry, SealPosition } from "../lib/seal-deployment.ts";
import {
  checkCreations,
  checkInitcode,
  readCreationReceipt,
  type Receipts,
} from "../release/ethereum-creations.ts";
import { verifyEthereumVerifierWiring } from "../lib/ethereum-verifiers.ts";
import { verifyDeploymentRoles } from "../lib/deployment-roles.ts";
import { sha256Hex } from "../lib/deploy-plan.ts";
import { connect, isLoopback } from "../lib/deploy-chain.ts";

type DeploymentRpc = ContractRunner & {
  send(method: string, args: unknown[]): Promise<unknown>;
  getCode(address: string, at: number): Promise<string>;
  getBlock(at: number | "latest" | "finalized"): Promise<{
    number: number;
    hash: string | null;
    transactions: readonly string[];
  } | null>;
  getTransaction?(hash: string): Promise<{
    from: string;
    to: string | null;
    hash: string;
    nonce: number;
    chainId: bigint;
    data: string;
    value: bigint;
    blockHash: string | null;
    blockNumber: number | null;
  } | null>;
  getTransactionReceipt(hash: string): Promise<{
    hash: string;
    status: number | null;
    blockHash: string;
    blockNumber: number;
    contractAddress: string | null;
  } | null>;
  destroy(): void;
};

async function anchor(rpc: DeploymentRpc, tag: "latest" | "finalized") {
  const block = await rpc.getBlock(tag);
  assert.ok(
    block?.hash &&
      /^0x[0-9a-f]{64}$/i.test(block.hash) &&
      Number.isSafeInteger(block.number) &&
      block.number > 0,
    `Missing or invalid ${tag} launch verification block`,
  );
  return { number: block.number, hash: block.hash };
}

type Creation = {
  step: string;
  address: string;
  hash: string;
  block: number;
  blockHash: string;
};

async function checkReceipts(
  rpc: DeploymentRpc,
  transactions: Creation[],
  contracts: SealJournalEntry[],
  cutoff: { number: number; hash: string },
  rehearsal: boolean,
  steps: string[],
) {
  assert.deepEqual(
    transactions.map((tx) => tx.step).sort(),
    [...steps].sort(),
    "Deployment transactions differ from the selected profile",
  );
  const creations = new Map<string, Creation>();
  const included = new Map<
    number,
    { hash: string; transactions: Set<string> }
  >();
  for (const tx of transactions) {
    assert.match(tx.hash, /^0x[0-9a-f]{64}$/);
    assert.match(tx.blockHash, /^0x[0-9a-f]{64}$/);
    if (tx.block === cutoff.number)
      assert.equal(tx.blockHash, cutoff.hash, "Deployment block mismatch");
    assert.ok(
      Number.isSafeInteger(tx.block) &&
        tx.block > 0 &&
        tx.block <= cutoff.number,
      rehearsal
        ? "Deployment outside rehearsal"
        : "Deployment transaction not finalized",
    );
    assert.ok(!creations.has(tx.hash), "Duplicate deployment transaction");
    const receipt = await readCreationReceipt(rpc, tx.hash);
    assert.ok(
      receipt?.status === 1 &&
        receipt.hash === tx.hash &&
        receipt.blockNumber === tx.block &&
        receipt.blockHash.toLowerCase() === tx.blockHash &&
        receipt.contractAddress &&
        getAddress(receipt.contractAddress) === getAddress(tx.address),
      "Deployment transaction receipt mismatch",
    );
    let canonical = included.get(tx.block);
    if (!canonical) {
      const block = await rpc.getBlock(tx.block);
      assert.ok(
        block?.hash && block.number === tx.block,
        tx.step === "SealPool"
          ? "Deployment checkpoint mismatch"
          : "Deployment block mismatch",
      );
      canonical = {
        hash: block.hash,
        transactions: new Set(block.transactions),
      };
      included.set(tx.block, canonical);
    }
    assert.ok(
      canonical.hash.toLowerCase() === tx.blockHash &&
        canonical.transactions.has(tx.hash),
      "Deployment block mismatch",
    );
    creations.set(tx.hash, tx);
  }
  for (const contract of contracts) {
    const parent = creations.get(contract.hash);
    assert.ok(
      parent &&
        parent.block === contract.block &&
        (contract.createdBy ?? contract.name) === parent.step,
      "Missing verified contract creation receipt",
    );
    // The direct verifiers and deposit-address factory create one child at nonce 1.
    const expected = contract.createdBy
      ? getCreateAddress({ from: parent.address, nonce: 1 })
      : getAddress(parent.address);
    assert.equal(
      getAddress(contract.address),
      expected,
      "Created contract address mismatch",
    );
  }
}

/** Recheck adapter creations from public transaction data. Compiled artifacts
 * and the original deployment journal are not needed on a build machine. */
async function checkMargin(
  rpc: DeploymentRpc,
  target: ProductionProfile,
  pool: string,
  generation: MarginDeployment,
  cutoff: { number: number; hash: string },
  rehearsal: boolean,
  runtime: Map<string, string>,
  contracts: Map<string, { name: string; creationTx: string }>,
) {
  const roles = Object.keys(marginPins) as (keyof typeof marginPins)[];
  assert.ok(
    rpc.getTransaction &&
      Array.isArray(generation.creationTxs) &&
      generation.creationTxs.length === roles.length,
    "Missing margin creations",
  );
  const transactions = await Promise.all(
    generation.creationTxs.map((hash) => {
      assert.match(hash, /^0x[0-9a-f]{64}$/);
      return rpc.getTransaction!(hash);
    }),
  );
  const first = transactions[0];
  assert.ok(
    first && first.blockNumber === generation.fromBlock,
    "Margin deployment block mismatch",
  );
  if (!rehearsal)
    assert.equal(first.from, target.deployer, "Wrong margin deployer");
  const layout = marginLayout(target, pool, first.from, first.nonce);
  for (const key of [
    "fees",
    "walletAdapter",
    "poolAdapter",
    "sponsor",
  ] as const)
    assert.equal(generation[key], layout[key], "Wrong margin role " + key);
  const steps = roles.map((step, i) => {
    const tx = transactions[i];
    assert.ok(
      tx &&
        tx.from === first.from &&
        tx.to === null &&
        tx.nonce === first.nonce + i &&
        tx.hash === generation.creationTxs[i] &&
        tx.value === 0n &&
        tx.chainId === BigInt(target.chainId) &&
        tx.blockHash &&
        tx.blockNumber &&
        tx.blockNumber >= generation.fromBlock,
      "Invalid margin creation",
    );
    checkInitcode(tx.data, marginPins[step], layout.args[step]);
    const address = layout.at(step);
    contracts.set(address, { name: step, creationTx: tx.hash });
    for (const [n, child] of (
      layout.descendants.get(address) ?? []
    ).entries()) {
      contracts.set(child, {
        name: n === 0 ? "SealMarginAccount" : "MarginLidoStaking",
        creationTx: tx.hash,
      });
    }
    return {
      step,
      hash: tx.hash,
      blockHash: tx.blockHash,
      block: tx.blockNumber,
      address,
    };
  });
  await checkReceipts(rpc, steps, [], cutoff, rehearsal, roles);
  const addresses = [
    ...steps.map((tx) => tx.address),
    ...[...layout.descendants.values()].flat(),
  ];
  assert.deepEqual(
    Object.keys(generation.codeHashes).sort(),
    addresses.sort(),
    "Wrong margin pins",
  );
  for (const address of addresses) {
    assert.ok(!runtime.has(address), "Duplicate margin runtime");
    const hash = generation.codeHashes[address];
    assert.match(hash, /^0x[0-9a-f]{64}$/);
    runtime.set(address, hash);
  }
}

function checkLaunchPositions(rows: SealPosition[], expected: SealPosition[]) {
  assert.ok(
    Array.isArray(rows) && rows.length === expected.length,
    "Launch position count mismatch",
  );
  const positions = new Map(rows.map((row) => [row.id.toLowerCase(), row]));
  for (const position of expected) {
    const row = positions.get(position.id.toLowerCase());
    assert.ok(
      row &&
        getAddress(row.token) === getAddress(position.token) &&
        row.mode === position.mode &&
        row.symbol === position.symbol &&
        row.decimals === position.decimals,
      `Launch position mismatch for ${position.symbol} ${position.mode}`,
    );
  }
}

/** Reconstructs each signed core creation from public data, as the candidate
 * check does: signer, nonce, initcode, constructor inputs and receipt. */
export type CreationCheck = (
  rpc: DeploymentRpc,
  receipts: Receipts,
  byName: Map<string, SealJournalEntry>,
  height: number,
  network: ProductionProfile,
) => Promise<unknown>;

// connect() returns a JsonRpcProvider, which is what checkCreations reads.
const signedCreations: CreationCheck = (rpc, ...rest) =>
  checkCreations(
    rpc as unknown as Parameters<typeof checkCreations>[0],
    ...rest,
  );

export async function verifyMainnetDeployment(
  directory: string,
  provider: (url: string) => DeploymentRpc = connect,
  rehearsal = false,
  network: NetworkName = "ethereum",
  creations: CreationCheck = signedCreations,
) {
  const target = productionProfile(network);
  const label = network === "ethereum" ? "Ethereum" : "Base";
  const {
    chainId,
    positions,
    poolManager: manager,
    weth,
    aavePool: aave,
  } = target;
  const records: Record<string, string> = {};
  const read = async (file: string) => {
    const bytes = await readFile(join(directory, file));
    records[file] = sha256Hex(bytes);
    return JSON.parse(bytes.toString());
  };
  const [wallet, pins, receipts] = await Promise.all([
    read("mainnet-config.json"),
    read("relayer-pins.json"),
    read("deployment-receipts.json"),
  ]);
  assert.ok(
    !wallet.preview &&
      (rehearsal
        ? wallet.local === true && wallet.fork?.chainId === chainId
        : wallet.local === false && !wallet.fork),
    "Deployment record does not match the selected live or rehearsal target",
  );
  const pool = getAddress(wallet.pool);
  assert.notEqual(pool, ZeroAddress);
  for (const record of [wallet, wallet.sealPool, pins, receipts]) {
    assert.equal(
      record.chainId,
      chainId,
      network === "base"
        ? "Expected Base chain ID 8453"
        : "Expected Ethereum chain ID 1",
    );
    assert.equal(getAddress(record.pool), pool, "Deployment pool mismatch");
  }
  assert.equal(wallet.version, 1);
  assert.equal(pins.version, 1);
  assert.ok(
    wallet.sealPool.positions?.length &&
      receipts.transactions?.length &&
      receipts.contracts?.length,
    "Deployment receipts and positions are required",
  );
  const runtime = new Map<string, string>();
  for (const [address, hash] of Object.entries(pins.codeHashes)) {
    assert.ok(
      typeof hash === "string" &&
        /^0x[0-9a-f]{64}$/.test(hash) &&
        !/^0x0+$/.test(hash),
    );
    runtime.set(getAddress(address), hash);
  }
  for (const table of [wallet.codeHashes, wallet.sealPool.codeHashes]) {
    assert.ok(
      Object.keys(table).some((address) => getAddress(address) === pool),
      "Wallet is missing the pool runtime pin",
    );
    for (const [address, hash] of Object.entries(table))
      assert.equal(
        runtime.get(getAddress(address)),
        hash,
        "Wallet and relayer runtime hashes disagree",
      );
  }
  for (const contract of receipts.contracts) {
    const address = getAddress(contract.address);
    assert.match(contract.codeHash, /^0x[0-9a-f]{64}$/);
    if (runtime.has(address))
      assert.equal(
        runtime.get(address),
        contract.codeHash,
        "Receipt runtime hash mismatch",
      );
    runtime.set(address, contract.codeHash);
  }
  const contracts = new Map<string, { name: string; creationTx: string }>();
  for (const contract of receipts.contracts) {
    const address = getAddress(contract.address);
    assert.ok(!contracts.has(address), "Duplicate deployed contract address");
    contracts.set(address, { name: contract.name, creationTx: contract.hash });
  }
  verifyDeploymentRoles(wallet.sealPool, contracts);
  const release = receipts.release;
  assert.equal(release?.chainId, chainId, "Launch receipt record required");
  assert.equal(
    getAddress(release.poolManager),
    manager,
    "Release pool manager mismatch",
  );
  assert.equal(
    getAddress(wallet.sealPool.poolManager),
    manager,
    "Wallet pool manager mismatch",
  );
  assert.equal(getAddress(wallet.aavePool), aave, "Wallet Aave pool mismatch");
  assert.equal(
    getAddress(wallet.sealPool.aavePool),
    aave,
    "Deployment Aave pool mismatch",
  );
  assert.equal(
    getAddress(wallet.sealPool.weth),
    weth,
    "Deployment WETH mismatch",
  );
  assert.equal(
    release.positions,
    positions.length,
    "Release position count mismatch",
  );
  checkLaunchPositions(wallet.sealPool.positions, positions);
  checkLaunchPositions(release.launchPositions, positions);
  assert.equal(release.intentFillFeeBps, 0, "Unreviewed launch intent fee");
  assert.match(release.commit, /^[0-9a-f]{40}$/, "Invalid deployment commit");
  assert.equal(
    release.planSha256,
    target.planSha256(release.commit),
    `Wrong ${label} deployment profile`,
  );
  assert.equal(
    release.target,
    rehearsal ? "fork-" + wallet.fork.blockHash : network,
    `Wrong ${label} deployment target`,
  );

  if (!rehearsal) {
    const deployer = target.deployer;
    assert.equal(release.deployer, deployer, "Release deployer mismatch");
    assert.equal(
      getAddress(receipts.deployer),
      deployer,
      "Receipt deployer mismatch",
    );
  }

  const checkpoint = wallet.rpcPolicy.checkpoint;
  const poolTx = (receipts.transactions as Creation[]).find(
    (tx) => tx.hash === contracts.get(pool)?.creationTx,
  );
  assert.ok(
    poolTx &&
      getAddress(poolTx.address) === pool &&
      checkpoint.number === poolTx.block &&
      checkpoint.hash === poolTx.blockHash,
    "Deployment checkpoint must match the pool creation",
  );
  assert.ok(
    wallet.sealPool.deploymentBlock === poolTx.block &&
      wallet.sealPool.fromBlock === poolTx.block,
    "Wallet scan start must match the pool creation",
  );

  const endpoint = new URL(wallet.rpcUrl);
  assert.ok(
    (rehearsal
      ? isLoopback(endpoint.href) &&
        ["http:", "https:"].includes(endpoint.protocol)
      : endpoint.protocol === "https:") &&
      !endpoint.username &&
      !endpoint.password,
    `A public HTTPS ${label} RPC is required`,
  );
  const rpc = provider(endpoint.href);
  try {
    assert.equal(
      BigInt(String(await rpc.send("eth_chainId", []))),
      BigInt(chainId),
      "RPC is on the wrong chain",
    );
    let fork: { number: number; hash: string } | null = null;
    if (rehearsal) {
      const client = String(await rpc.send("web3_clientVersion", []));
      assert.match(client, /anvil/i);
      const info = (await rpc.send("anvil_nodeInfo", [])) as {
        forkConfig?: { forkBlockNumber?: number };
      };
      assert.equal(
        Number(info.forkConfig?.forkBlockNumber),
        wallet.fork.blockNumber,
      );
      const forkBlock = await rpc.getBlock(wallet.fork.blockNumber);
      assert.equal(
        forkBlock?.hash?.toLowerCase(),
        wallet.fork.blockHash.toLowerCase(),
        "Fork anchor mismatch",
      );
      assert.ok(forkBlock?.hash);
      assert.equal(forkBlock.number, wallet.fork.blockNumber);
      fork = { number: forkBlock.number, hash: forkBlock.hash };
    }
    // Anvil's synthetic finality lags the locally activated pool. A live
    // deployment must be visible at finality and still match the head.
    const finalized = rehearsal ? null : await anchor(rpc, "finalized");
    const latest = await anchor(rpc, "latest");
    const cutoff = finalized ?? latest;
    assert.ok(cutoff.number <= latest.number, "Finalized block exceeds latest");
    await checkReceipts(
      rpc,
      receipts.transactions,
      receipts.contracts,
      cutoff,
      rehearsal,
      Object.keys(target.creationCodeHashes),
    );
    // A receipt shows that a contract exists, not who created it or from
    // which initcode. Records may only name the release's own creations.
    await creations(
      rpc,
      receipts,
      new Map(
        (receipts.contracts as SealJournalEntry[]).map((row) => [
          row.name,
          row,
        ]),
      ),
      cutoff.number,
      target,
    );

    const margins: MarginDeployment[] = wallet.sealPool.marginAdapters ?? [];
    assert.ok(
      Array.isArray(margins) &&
        margins.every((m) => typeof m.open === "boolean") &&
        margins.filter((m) => m.open).length <= 1,
      "Invalid active margin deployment",
    );
    for (const m of margins) {
      assert.ok(m.fromBlock >= poolTx.block);
      await checkMargin(
        rpc,
        target,
        pool,
        m,
        cutoff,
        rehearsal,
        runtime,
        contracts,
      );
    }

    if (finalized?.number === latest.number) {
      assert.equal(
        finalized.hash,
        latest.hash,
        "Inconsistent finalized and latest block",
      );
    }
    const anchors =
      finalized && finalized.number !== latest.number
        ? [finalized, latest]
        : [latest];
    for (const head of anchors) {
      for (const [address, expected] of runtime) {
        const code = await rpc.getCode(address, head.number);
        assert.ok(
          code !== "0x" && keccak256(code) === expected,
          `${label} runtime mismatch at ${address}`,
        );
      }
      if (margins.length)
        await verifyMarginDependencies(
          rpc,
          target,
          pool,
          runtime.get(pool)!,
          head.number,
        );
      const at = { blockTag: head.number };
      await verifyEthereumVerifierWiring(
        rpc,
        head.number,
        pool,
        receipts.contracts,
      );
      const deployedPool = new Contract(pool, poolAbi, rpc);
      assert.equal(
        await deployedPool.POOL_MANAGER(at),
        manager,
        "Deployed pool manager mismatch",
      );
      assert.equal(
        await deployedPool.aavePool(at),
        aave,
        "Deployed Aave pool mismatch",
      );
      assert.equal(await deployedPool.weth(at), weth, "Deployed WETH mismatch");
      for (const position of positions)
        assert.ok(
          await deployedPool.registered(position.id, at),
          `Unregistered ${label} position: ${position.symbol} ${position.mode}`,
        );
      const adapter = new Contract(
        wallet.sealPool.intentAdapter,
        intentAbi,
        rpc,
      );
      assert.equal(
        await adapter.feeBps(at),
        BigInt(release.intentFillFeeBps),
        "Deployed intent fill fee mismatch",
      );
    }
    for (const head of anchors) {
      const block = await rpc.getBlock(head.number);
      assert.ok(
        block?.number === head.number && block.hash === head.hash,
        "Launch verification block changed",
      );
    }
    // Select only public fields from the records and RPC. Never carry forward
    // the wallet's endpoints, the private journal or the provider's fork URL.
    return {
      chainId,
      pool,
      fork,
      verifiedAt: latest,
      ...(finalized && { finalizedAt: finalized }),
      checkpoint: { number: poolTx.block, hash: poolTx.blockHash },
      poolManager: manager,
      positions,
      intentFillFeeBps: 0,
      commit: release.commit as string,
      planSha256: release.planSha256 as string,
      target: release.target as string,
      records: Object.fromEntries(Object.entries(records).sort()),
      contracts: [...runtime]
        .map(([address, codeHash]) => ({
          address,
          codeHash,
          ...contracts.get(address),
        }))
        .sort((a, b) => (a.address < b.address ? -1 : 1)),
    };
  } finally {
    rpc.destroy();
  }
}
