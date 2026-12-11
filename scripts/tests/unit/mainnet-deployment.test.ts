import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAddress, keccak256 } from "ethers";
import { verifyMainnetDeployment } from "../../build/mainnet-deployment.ts";

// Use real constructor/child relationships and named addresses from the recorded Sepolia
// rehearsal. The provider and runtime bytes here are synthetic and report chain ID 1.
const configDir = new URL("../../../config/sepolia/", import.meta.url);
const fromFixture = async (file: string) =>
  JSON.parse(await readFile(new URL(file, configDir), "utf8"));
const source = await fromFixture("deployment-receipts.json");
const layout = (await fromFixture("testnet-config.json")).sealPool;
const transactions = source.transactions.filter(
  (tx: { step: string }) => !/^(Sepolia|Register |Aave reserve)/.test(tx.step),
);
const blocks = new Map(transactions.map((tx: any) => [tx.hash, tx]));
const codes = new Map<string, string>();
const contracts = source.contracts
  .filter((row: any) => blocks.has(row.hash) && row.name !== "RfqCalldata")
  .map((row: any, index: number) => {
    const code = "0x60" + index.toString(16).padStart(2, "0");
    codes.set(getAddress(row.address), code);
    return { ...row, codeHash: keccak256(code) };
  });
const codeHashes = Object.fromEntries(
  contracts.map((contract: any) => [contract.address, contract.codeHash]),
);
const blockHash = transactions[0].blockHash;
const record = { version: 1, chainId: 1, pool: layout.pool, codeHashes };
const wallet = {
  ...record,
  local: false,
  rpcUrl: "https://rpc.example",
  rpcPolicy: { checkpoint: { number: transactions[0].block, hash: blockHash } },
  sealPool: { ...layout, ...record },
};
let directory: string;
before(async () => {
  directory = await mkdtemp(join(tmpdir(), "seal-wallet-release-"));
  for (const [name, value] of Object.entries({
    "mainnet-config": wallet,
    "relayer-pins": record,
    "deployment-receipts": { ...record, transactions, contracts },
  }))
    await writeFile(join(directory, name + ".json"), JSON.stringify(value));
});
after(async () => rm(directory, { recursive: true, force: true }));
const rpc = {
  send: async () => "0x1",
  getBlock: async () => ({ hash: blockHash }),
  getCode: async (address: string) => codes.get(getAddress(address)) ?? "0x",
  getTransactionReceipt: async (hash: string) => {
    const tx = blocks.get(hash) as
      | { blockHash: string; block: number; address: string }
      | undefined;
    return tx
      ? {
          status: 1,
          blockHash: tx.blockHash,
          blockNumber: tx.block,
          contractAddress: tx.address,
        }
      : null;
  },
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

test("substituting a different pinned verifier is rejected before contacting Ethereum", async () => {
  const copy = await mkdtemp(join(tmpdir(), "seal-wrong-role-"));
  try {
    for (const file of ["relayer-pins.json", "deployment-receipts.json"])
      await writeFile(join(copy, file), await readFile(join(directory, file)));
    await writeFile(
      join(copy, "mainnet-config.json"),
      JSON.stringify({
        ...wallet,
        sealPool: {
          ...wallet.sealPool,
          transactVerifier: layout.consolidateVerifier,
        },
      }),
    );
    await assert.rejects(
      verifyMainnetDeployment(copy, () => {
        throw new Error("unexpected RPC call");
      }),
      /Wrong deployed contract for transactVerifier/,
    );
  } finally {
    await rm(copy, { recursive: true, force: true });
  }
});
