/** Reconstruct each signed CREATE using public data only. No signer or local artifacts. */
import assert from "node:assert/strict";
import {
  AbiCoder,
  Transaction,
  dataLength,
  dataSlice,
  getAddress,
  getCreateAddress,
  keccak256,
  type JsonRpcProvider,
} from "ethers";
import ethereum from "../../seal-pool/packages/contracts/deployments/profiles/ethereum.json" with { type: "json" };
import type { SealJournalEntry } from "../lib/seal-deployment.ts";
import { verifyDeploymentRoles } from "../lib/deployment-roles.ts";
import { ethereumWeth } from "../lib/ethereum-listings.ts";
import { retry, sleep } from "../lib/deploy-chain.ts";

type Creation = {
  step: string;
  hash: string;
  address: string;
  block: number;
  blockHash: string;
  gasUsed: string;
};
export type Receipts = {
  deployer: string;
  chainId: number;
  pool: string;
  transactions: Creation[];
  contracts: SealJournalEntry[];
};

const pins = ethereum.deployment.creationCodeHashes;
const ethereumNetwork = {
  chainId: 1,
  aavePool: ethereum.aavePool,
  weth: ethereumWeth,
  poolManager: ethereum.authorities.poolManager,
};
export const children = {
  TransactConstraintsP100T: "TransactVerifierP100T",
  ConsolidateConstraintsP100T: "ConsolidateVerifierP100T",
  SealDepositAddress: "SealDepositAddressFactory",
} as const;

// An independent description of the constructor arguments in deploySealPool.
// Each parameter is an address. Force a decision here on every profile change.
export function constructors(
  address: (name: string) => string,
  network = ethereumNetwork,
) {
  const pool = address("SealPool");
  return {
    Poseidon1KB16: [],
    TransactP100TData: [],
    TransactVerifierP100T: [address("TransactP100TData")],
    ConsolidateP100TData: [],
    ConsolidateVerifierP100T: [address("ConsolidateP100TData")],
    RootTransact16P100Data0: [],
    RootTransact16P100Data1: [],
    RootTransact16P100Data2: [],
    RootVerifierTransact16P100: [0, 1, 2].map((part) =>
      address("RootTransact16P100Data" + part),
    ),
    BatchSettlement: [address("RootVerifierTransact16P100")],
    SealPool: [
      address("TransactVerifierP100T"),
      address("Poseidon1KB16"),
      network.aavePool,
      network.weth,
      address("BatchSettlement"),
      address("ConsolidateVerifierP100T"),
      network.poolManager,
    ],
    IntentAdapter: [pool],
    RfqAdapter: [pool],
    DepositAdapter: [pool],
    CallAdapter: [pool],
    ConvertAdapter: [pool],
    SealRouteSolver: [address("IntentAdapter")],
    SealDepositAddressFactory: [pool],
  } satisfies Record<keyof typeof pins, string[]>;
}

export function checkInitcode(
  data: string,
  pin: string,
  args: (string | bigint)[],
) {
  const split = dataLength(data) - args.length * 32;
  assert.ok(
    split > 0 && keccak256(dataSlice(data, 0, split)) === pin,
    "Creation code hash mismatch",
  );
  assert.equal(
    dataSlice(data, split),
    AbiCoder.defaultAbiCoder().encode(
      args.map((arg) => (typeof arg === "bigint" ? "uint256" : "address")),
      args,
    ),
    "Constructor argument mismatch",
  );
}

export function checkInventory(
  receipts: Receipts,
  config: Record<string, unknown>,
) {
  const entries = receipts.contracts;
  assert.deepEqual(
    entries.map((c) => c.name).sort(),
    [...Object.keys(pins), ...Object.keys(children)].sort(),
    "Wrong contract inventory",
  );
  assert.deepEqual(
    receipts.transactions.map((t) => t.step),
    Object.keys(pins),
    "Wrong creation inventory",
  );
  const byAddress = new Map(entries.map((c) => [getAddress(c.address), c]));
  assert.equal(byAddress.size, entries.length, "Duplicate contract address");
  const roles = verifyDeploymentRoles(config, byAddress);
  assert.equal(roles.pool, getAddress(receipts.pool), "Different pool");
  const byName = new Map(entries.map((c) => [c.name, c]));
  const hashes = new Set<string>();
  for (const tx of receipts.transactions) {
    const row = byName.get(tx.step)!;
    assert.match(tx.hash, /^0x[0-9a-f]{64}$/);
    assert.match(tx.blockHash, /^0x[0-9a-f]{64}$/);
    assert.ok(!hashes.has(tx.hash), "Repeated creation hash");
    hashes.add(tx.hash);
    assert.ok(
      row.createdBy === undefined &&
        row.hash === tx.hash &&
        row.block === tx.block &&
        row.gas === tx.gasUsed &&
        getAddress(row.address) === getAddress(tx.address),
      "Creation record mismatch",
    );
  }
  for (const [name, parentName] of Object.entries(children)) {
    const child = byName.get(name)!;
    const parent = byName.get(parentName)!;
    assert.ok(
      child.createdBy === parentName &&
        child.hash === parent.hash &&
        child.block === parent.block &&
        child.gas === null &&
        getAddress(child.address) ===
          getCreateAddress({ from: parent.address, nonce: 1 }),
      "Constructor child mismatch",
    );
  }
  return { byName, roles };
}

export function checkSignedCreation(
  signed: Transaction,
  hash: string,
  from: string,
  address: string,
  chainId = 1,
) {
  assert.ok(
    signed.hash === hash &&
      signed.from === from &&
      signed.to === null &&
      signed.chainId === BigInt(chainId) &&
      signed.type === 2 &&
      signed.value === 0n &&
      signed.gasLimit <= BigInt(ethereum.deployment.txGasCap) &&
      getCreateAddress({ from, nonce: signed.nonce }) === address,
    "Signed creation mismatch",
  );
}

type Reader = Pick<
  JsonRpcProvider,
  "getBlock" | "getTransaction" | "getTransactionReceipt"
>;

// A load-balanced RPC can intermittently return null for a finalized creation.
// Validate the first receipt it does return, even if it conflicts with the pins.
export async function readCreationReceipt<T>(
  rpc: { getTransactionReceipt(hash: string): Promise<T | null> },
  hash: string,
) {
  let receipt = await rpc.getTransactionReceipt(hash);
  for (const delay of [250, 500, 1000]) {
    if (receipt !== null) break;
    await sleep(delay);
    receipt = await rpc.getTransactionReceipt(hash);
  }
  return receipt;
}

export async function checkCreations(
  rpc: Reader,
  receipts: Receipts,
  byName: Map<string, SealJournalEntry>,
  height: number,
  network = ethereumNetwork,
) {
  const from = getAddress(receipts.deployer);
  assert.equal(receipts.chainId, network.chainId, "Wrong creation chain");
  assert.notEqual(from, getAddress(network.poolManager));
  const args = constructors(
    (name) => getAddress(byName.get(name)!.address),
    network,
  );
  const checked = [];
  let firstNonce: number | undefined;
  for (const record of receipts.transactions) {
    const name = record.step as keyof typeof pins;
    const { hash, block, blockHash } = record;
    assert.ok(
      Number.isSafeInteger(block) && block > 0 && block <= height,
      "Creation outside checked history",
    );
    const tx = await retry(() => rpc.getTransaction(hash));
    assert.ok(
      tx &&
        tx.blockHash === blockHash &&
        tx.blockNumber === block &&
        tx.hash === hash,
      "Missing creation transaction",
    );
    const canonical = await retry(() => rpc.getBlock(block));
    assert.ok(
      canonical?.number === block &&
        canonical.hash === blockHash &&
        canonical.transactions[tx.index] === hash,
      "Noncanonical creation",
    );
    const signed = Transaction.from(tx);
    const address = getAddress(record.address);
    assert.equal(tx.from, from, "Different deployment signer");
    checkSignedCreation(signed, hash, from, address, network.chainId);
    firstNonce ??= signed.nonce;
    assert.equal(
      signed.nonce,
      firstNonce + checked.length,
      "Unexpected deployment nonce",
    );
    assert.equal(
      dataLength(signed.data),
      byName.get(name)!.initcodeBytes,
      "Wrong initcode size",
    );
    checkInitcode(signed.data, pins[name], args[name]);
    const receipt = await retry(() => readCreationReceipt(rpc, hash));
    assert.ok(
      receipt &&
        receipt.status === 1 &&
        receipt.index === tx.index &&
        receipt.blockNumber === block &&
        receipt.blockHash === blockHash &&
        receipt.hash === hash &&
        receipt.to === null &&
        receipt.from === from &&
        receipt.contractAddress === address &&
        receipt.gasUsed > 0n &&
        receipt.gasUsed <= signed.gasLimit &&
        receipt.gasUsed.toString() === record.gasUsed,
      "Creation receipt mismatch",
    );
    checked.push({
      step: name,
      address,
      hash,
      block,
      blockHash,
      gasUsed: record.gasUsed,
      initcodeHash: keccak256(signed.data),
    });
  }
  return checked;
}
