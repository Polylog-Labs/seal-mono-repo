import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keccak256 } from "ethers";
import { verifyMainnetDeployment } from "../../build/mainnet-deployment.ts";

const pool = "0x0000000000000000000000000000000000000001";
const code = "0x6000";
const hash = keccak256(code);
const codeHashes = { [pool]: hash };
const blockHash = "0x" + "aa".repeat(32);
const txHash = "0x" + "bb".repeat(32);
const contracts = {
  pool,
  hasher: pool,
  transactVerifier: pool,
  consolidateVerifier: pool,
  aggregateVerifier: pool,
  batchSettlement: pool,
};
let directory: string;
before(async () => {
  directory = await mkdtemp(join(tmpdir(), "seal-wallet-release-"));
  const record = { version: 1, chainId: 1, pool, codeHashes };
  const wallet = {
    ...record,
    local: false,
    rpcUrl: "https://rpc.example",
    rpcPolicy: { checkpoint: { number: 10, hash: blockHash } },
    sealPool: { ...record, ...contracts, positions: [{ token: pool }] },
  };
  for (const [name, value] of Object.entries({
    "mainnet-config": wallet,
    "relayer-pins": record,
    "deployment-receipts": {
      ...record,
      transactions: [{ hash: txHash, block: 10, blockHash }],
      contracts: [{ address: pool, codeHash: hash, hash: txHash }],
    },
  })) {
    await writeFile(join(directory, name + ".json"), JSON.stringify(value));
  }
});
after(async () => rm(directory, { recursive: true, force: true }));
const receipt = {
  status: 1,
  blockHash,
  blockNumber: 10,
  contractAddress: pool,
};
const rpc = {
  send: async () => "0x1",
  getBlock: async () => ({ hash: blockHash }),
  getCode: async () => code,
  getTransactionReceipt: async () => receipt,
  destroy() {},
};
test("joins the deployment record to successful creation receipts and latest Ethereum code", async () => {
  await verifyMainnetDeployment(directory, () => rpc);
  await assert.rejects(
    verifyMainnetDeployment(directory, () => ({
      ...rpc,
      send: async () => "0xaa36a7",
    })),
    /wrong chain/,
  );
  await assert.rejects(
    verifyMainnetDeployment(directory, () => ({
      ...rpc,
      getCode: async () => "0x01",
    })),
    /runtime mismatch/,
  );
  await assert.rejects(
    verifyMainnetDeployment(directory, () => ({
      ...rpc,
      getTransactionReceipt: async () => null,
    })),
    /transaction receipt mismatch/,
  );
  await assert.rejects(
    verifyMainnetDeployment(directory, () => ({
      ...rpc,
      getBlock: async () => null,
    })),
    /checkpoint mismatch/,
  );
});
