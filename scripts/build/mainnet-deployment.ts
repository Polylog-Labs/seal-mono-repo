// The hosted wallet and relayer use the same reviewed run. Verify its public records before bundling.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getAddress, getCreateAddress, keccak256, ZeroAddress } from "ethers";
import { verifyDeploymentRoles } from "../lib/deployment-roles.ts";
import { connect, isLoopback } from "../lib/deploy-chain.ts";

type DeploymentRpc = {
  send(method: string, args: unknown[]): Promise<unknown>;
  getCode(address: string, at: string): Promise<string>;
  getBlock(at: number): Promise<{ hash: string | null } | null>;
  getTransactionReceipt(hash: string): Promise<{
    status: number | null;
    blockHash: string;
    blockNumber: number;
    contractAddress: string | null;
  } | null>;
  destroy(): void;
};

export async function verifyMainnetDeployment(
  directory: string,
  provider: (url: string) => DeploymentRpc = connect,
  rehearsal = false,
) {
  const read = async (file: string) =>
    JSON.parse(await readFile(join(directory, file), "utf8"));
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
  const contracts = new Map<string, { name: string }>();
  for (const contract of receipts.contracts) {
    const address = getAddress(contract.address);
    assert.ok(!contracts.has(address), "Duplicate deployed contract address");
    contracts.set(address, { name: contract.name });
  }
  verifyDeploymentRoles(wallet.sealPool, contracts);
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
    for (const [address, expected] of runtime) {
      const code = await rpc.getCode(address, "latest");
      assert.ok(
        code !== "0x" && keccak256(code) === expected,
        "Ethereum runtime mismatch at " + address,
      );
    }
    const checkpoint = wallet.rpcPolicy.checkpoint;
    const block = await rpc.getBlock(checkpoint.number);
    assert.equal(
      block?.hash?.toLowerCase(),
      checkpoint.hash.toLowerCase(),
      "Deployment checkpoint mismatch",
    );
  } finally {
    rpc.destroy();
  }
}
