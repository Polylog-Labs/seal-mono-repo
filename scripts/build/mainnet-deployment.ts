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
import ethereum from "../../seal-pool/packages/contracts/deployments/profiles/ethereum.json" with { type: "json" };
import poolAbi from "../../seal-pool/packages/sdk/src/abi/SealPool.json" with { type: "json" };
import intentAbi from "../../seal-pool/packages/sdk/src/abi/IntentAdapter.json" with { type: "json" };
import {
  ethereumLaunchPositions,
  ethereumWeth,
} from "../lib/ethereum-listings.ts";
import type { SealPosition } from "../lib/seal-deployment.ts";
import { verifyEthereumVerifierWiring } from "../lib/ethereum-verifiers.ts";
import { verifyDeploymentRoles } from "../lib/deployment-roles.ts";
import { sha256Hex } from "../lib/deploy-plan.ts";
import { connect, isLoopback } from "../lib/deploy-chain.ts";

type DeploymentRpc = ContractRunner & {
  send(method: string, args: unknown[]): Promise<unknown>;
  getCode(address: string, at: number): Promise<string>;
  getBlock(
    at: number | "latest",
  ): Promise<{ number: number; hash: string | null } | null>;
  getTransactionReceipt(hash: string): Promise<{
    status: number | null;
    blockHash: string;
    blockNumber: number;
    contractAddress: string | null;
  } | null>;
  destroy(): void;
};

function checkLaunchPositions(rows: SealPosition[], expected: SealPosition[]) {
  assert.ok(
    Array.isArray(rows) && rows.length === expected.length,
    "Ethereum launch position count mismatch",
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
      `Ethereum launch position mismatch for ${position.symbol} ${position.mode}`,
    );
  }
}

export async function verifyMainnetDeployment(
  directory: string,
  provider: (url: string) => DeploymentRpc = connect,
  rehearsal = false,
) {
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
        ? wallet.local === true && wallet.fork?.chainId === 1
        : wallet.local === false && !wallet.fork),
    "Deployment record does not match the selected live or rehearsal target",
  );
  const pool = getAddress(wallet.pool);
  assert.notEqual(pool, ZeroAddress);
  for (const record of [wallet, wallet.sealPool, pins, receipts]) {
    assert.equal(record.chainId, 1, "Expected Ethereum chain ID 1");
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
  assert.equal(release?.chainId, 1, "Ethereum launch receipt record required");
  const manager = getAddress(ethereum.authorities.poolManager);
  const aave = getAddress(ethereum.aavePool);
  const weth = getAddress(ethereumWeth);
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
  const positions = ethereumLaunchPositions();
  assert.equal(
    release.positions,
    positions.length,
    "Release position count mismatch",
  );
  checkLaunchPositions(wallet.sealPool.positions, positions);
  checkLaunchPositions(release.launchPositions, positions);
  assert.equal(release.intentFillFeeBps, 0, "Unreviewed launch intent fee");
  const endpoint = new URL(wallet.rpcUrl);
  assert.ok(
    (rehearsal
      ? isLoopback(endpoint.href) &&
        ["http:", "https:"].includes(endpoint.protocol)
      : endpoint.protocol === "https:") &&
      !endpoint.username &&
      !endpoint.password,
    "A public HTTPS Ethereum RPC is required",
  );
  const rpc = provider(endpoint.href);
  try {
    assert.equal(
      BigInt(String(await rpc.send("eth_chainId", []))),
      1n,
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
    const creations = new Map<string, string>();
    for (const tx of receipts.transactions) {
      assert.match(tx.hash, /^0x[0-9a-f]{64}$/i);
      const receipt = await rpc.getTransactionReceipt(tx.hash);
      assert.ok(
        receipt?.status === 1 &&
          receipt.blockNumber === tx.block &&
          receipt.blockHash.toLowerCase() === tx.blockHash.toLowerCase(),
        "Deployment transaction receipt mismatch",
      );
      if (receipt.contractAddress)
        creations.set(tx.hash, getAddress(receipt.contractAddress));
    }
    for (const contract of receipts.contracts) {
      const parent = creations.get(contract.hash);
      const address = getAddress(contract.address);
      // Each direct verifier and the deposit-address factory deploy their implementation as their first CREATE.
      assert.ok(
        parent &&
          (parent === address ||
            getCreateAddress({ from: parent, nonce: 1 }) === address),
        "Missing verified contract creation receipt",
      );
    }
    // Check the state the wallet will use. All reads share a recent block and require no archive history.
    const head = await rpc.getBlock("latest");
    assert.ok(head?.hash, "Missing launch verification block");
    for (const [address, expected] of runtime) {
      const code = await rpc.getCode(address, head.number);
      assert.ok(
        code !== "0x" && keccak256(code) === expected,
        "Ethereum runtime mismatch at " + address,
      );
    }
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
        `Unregistered Ethereum position: ${position.symbol} ${position.mode}`,
      );
    const adapter = new Contract(wallet.sealPool.intentAdapter, intentAbi, rpc);
    assert.equal(
      await adapter.feeBps(at),
      BigInt(release.intentFillFeeBps),
      "Deployed intent fill fee mismatch",
    );
    assert.equal(
      (await rpc.getBlock(head.number))?.hash,
      head.hash,
      "Launch verification block changed",
    );
    const checkpoint = wallet.rpcPolicy.checkpoint;
    const block = await rpc.getBlock(checkpoint.number);
    assert.equal(
      block?.hash?.toLowerCase(),
      checkpoint.hash.toLowerCase(),
      "Deployment checkpoint mismatch",
    );
    assert.ok(block?.hash);
    // Select only public fields from the records and RPC. Never carry forward
    // the wallet's endpoints, the private journal or the provider's fork URL.
    return {
      chainId: 1,
      pool,
      fork,
      verifiedAt: { number: head.number, hash: head.hash },
      checkpoint: { number: block.number, hash: block.hash },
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
