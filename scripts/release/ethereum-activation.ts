/** Compare the public launch file and the Safe transaction to the reviewed
 * listing sequence. This module never requests an approval or a signature. */
import assert from "node:assert/strict";
import {
  Contract,
  Interface,
  TypedDataEncoder,
  ZeroAddress,
  concat,
  dataLength,
  keccak256,
  solidityPacked,
  type JsonRpcProvider,
  type Log,
} from "ethers";
import { retry } from "../lib/deploy-chain.ts";
import { sha256Hex } from "../lib/deploy-plan.ts";
import { listingFile } from "../lib/ethereum-listings.ts";
import {
  productionProfile,
  type ProductionProfile,
} from "../lib/production-profile.ts";

type LaunchTarget = Pick<
  ProductionProfile,
  "poolManager" | "chainId" | "positions"
>;
const ethereum = productionProfile("ethereum");
const pool = new Interface([
  "function registerPosition(address token,uint256 mode)",
  "event PositionRegistered(uint256 indexed positionId,address indexed token,uint256 mode)",
]);
// Same Safe 1.5.0 helper as the fork rehearsal. The canonical deployment is
// pinned in safe-deployments/src/assets/v1.5.0/multi_send_call_only.json.
const multiSend = "0xA83c336B20401Af773B6219BA5027174338D1836";
const multiSendHash =
  "0xcdbdcec38d2f1c7d961b0029ff8416b7e86e9974d6f0e9c9580c7d17fcfb6663";
const callOnly = new Interface(["function multiSend(bytes)"]);
const safe = new Interface([
  "function nonce() view returns (uint256)",
  "function getTransactionHash(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,uint256) view returns (bytes32)",
  "event ExecutionSuccess(bytes32 indexed txHash,uint256 payment)",
]);

const types = {
  SafeTx: [
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "data", type: "bytes" },
    { name: "operation", type: "uint8" },
    { name: "safeTxGas", type: "uint256" },
    { name: "baseGas", type: "uint256" },
    { name: "gasPrice", type: "uint256" },
    { name: "gasToken", type: "address" },
    { name: "refundReceiver", type: "address" },
    { name: "nonce", type: "uint256" },
  ],
};

export type LaunchFile = { bytes: Uint8Array; nonce?: bigint };
export type Registration = {
  id: string;
  transaction: string;
  block: number;
  blockHash: string;
};

export function launchNonce(active: boolean, batch?: string, nonce?: string) {
  if (batch !== undefined) assert.ok(batch.length > 0, "Empty launch path");
  if (active && batch) {
    assert.ok(
      nonce && /^(0|[1-9][0-9]{0,77})$/.test(nonce),
      "Supply the reviewed Safe nonce",
    );
    const parsed = BigInt(nonce);
    assert.ok(parsed < 2n ** 256n, "Invalid Safe nonce");
    return parsed;
  }
  assert.equal(
    nonce,
    undefined,
    "Only supply a nonce when confirming a launch file",
  );
  return undefined;
}

/** Use exact bytes to exclude duplicate JSON keys, extra fields and any
 * divergence from the canonical import file. Independently pack the actual
 * calls from the position IDs and profile in the rehearsed order. */
export function launchAction(
  address: string,
  bytes: Uint8Array,
  nonce: bigint,
  target: LaunchTarget = ethereum,
) {
  const { poolManager: manager, positions, chainId } = target;
  const file = listingFile(address, manager, positions, chainId);
  const expected = Buffer.from(JSON.stringify(file, null, 2) + "\n");
  assert.ok(expected.equals(bytes), "Different Safe launch file");
  const calls = positions.map(({ token, id }) => {
    const data = pool.encodeFunctionData("registerPosition", [
      token,
      BigInt(id) >> 160n,
    ]);
    return solidityPacked(
      ["uint8", "address", "uint256", "uint256", "bytes"],
      [0, address, 0, dataLength(data), data],
    );
  });
  const data = callOnly.encodeFunctionData("multiSend", [concat(calls)]);
  const action = {
    to: multiSend,
    value: 0n,
    data,
    operation: 1,
    safeTxGas: 0n,
    baseGas: 0n,
    gasPrice: 0n,
    gasToken: ZeroAddress,
    refundReceiver: ZeroAddress,
  };
  const hash = TypedDataEncoder.hash(
    { chainId, verifyingContract: manager },
    types,
    { ...action, nonce },
  );
  // Keep the ABI order explicit. EIP-712 looks up values by name.
  const args = [
    action.to,
    action.value,
    action.data,
    action.operation,
    action.safeTxGas,
    action.baseGas,
    action.gasPrice,
    action.gasToken,
    action.refundReceiver,
  ] as const;
  return { address, args, hash, manager, positions, chainId };
}

type Request = ReturnType<typeof launchAction>;

/** The fields of an activation receipt that the check binds. */
export type ExecutionReceipt = {
  hash: string;
  status: number | null;
  blockNumber: number;
  blockHash: string;
  logs: readonly Pick<Log, "address" | "topics" | "data">[];
};

/** The outer transaction may call the Safe directly or through another
 * contract, such as an owner's contract wallet or a relay. It may be of any
 * type, including a legacy transaction without a chain ID or an L2 deposit
 * without a signature. Its target, value, calldata, signature and chain ID are
 * not compared. The Safe validates the signatures, and its success log for the
 * reviewed hash fixes the chain, calls, nonce and payment fields. Require that
 * log once, with every listing in order, in the successful receipt of this
 * transaction in this block. */
export function checkExecution(
  plan: Request,
  transaction: string,
  block: { number: number; hash: string },
  receipt: ExecutionReceipt,
) {
  const { manager, positions } = plan;
  assert.ok(
    receipt.hash === transaction &&
      receipt.status === 1 &&
      receipt.blockNumber === block.number &&
      receipt.blockHash === block.hash,
    "Different activation receipt",
  );
  const { logs } = receipt;
  // The candidate explorer returns a set sorted by ID. Check execution
  // order against the activation receipt, not the RPC log query.
  const registered = pool.getEvent("PositionRegistered")!;
  const listings = logs.filter(
    (log) =>
      log.address === plan.address && log.topics[0] === registered.topicHash,
  );
  assert.equal(listings.length, positions.length, "Different listing count");
  for (const [i, { id, token, mode }] of positions.entries()) {
    const expected = pool.encodeEventLog(registered, [
      id,
      token,
      mode === "idle" ? 0 : 1,
    ]);
    assert.deepEqual(
      listings[i].topics,
      expected.topics,
      "Different listing order",
    );
    assert.equal(listings[i].data, expected.data, "Different listing mode");
  }
  const success = safe.encodeEventLog(safe.getEvent("ExecutionSuccess")!, [
    plan.hash,
    0n,
  ]);
  const results = logs.filter(
    (log) => log.address === manager && log.topics[0] === success.topics[0],
  );
  assert.equal(results.length, 1, "Expected one Safe success");
  assert.deepEqual(results[0].topics, success.topics);
  assert.equal(results[0].data, success.data);
}

/** Read the activation receipt and its place in the canonical block. Never
 * read the transaction itself: a legacy transaction may carry no chain ID, and
 * an L2 deposit (type 0x7e) carries no signature for a parser to recover. */
export async function readExecution(
  rpc: Pick<JsonRpcProvider, "getBlock" | "getTransactionReceipt">,
  transaction: string,
  block: { number: number; hash: string },
): Promise<ExecutionReceipt> {
  const receipt = await retry(() => rpc.getTransactionReceipt(transaction));
  const canonical = await retry(() => rpc.getBlock(block.number));
  assert.ok(
    receipt &&
      canonical?.number === block.number &&
      canonical.hash === block.hash &&
      canonical.transactions[receipt.index] === transaction,
    "Missing Safe transaction or receipt",
  );
  return receipt;
}

export async function checkLaunch(
  rpc: JsonRpcProvider,
  height: number,
  address: string,
  batch: LaunchFile,
  events: Registration[],
  target: LaunchTarget = ethereum,
) {
  const { poolManager: manager } = target;
  const contract = new Contract(manager, safe, rpc);
  const at = { blockTag: height };
  const current: bigint = await retry(() => contract.nonce(at));
  const activation = events[0];
  // The independent release comparison requires the reviewed nonce. For a
  // standalone finalization without it, verify the first Safe execution of
  // that block. A later execution in the same block needs an explicit nonce.
  assert.ok(
    activation || batch.nonce === undefined,
    "Unexpected activation phase",
  );
  const nonce: bigint =
    batch.nonce ??
    (activation
      ? await retry(() => contract.nonce({ blockTag: activation.block - 1 }))
      : current);
  const plan = launchAction(address, batch.bytes, nonce, target);
  assert.equal(
    await retry(() => contract.getTransactionHash(...plan.args, nonce, at)),
    plan.hash,
    "Safe hash disagrees with the local EIP-712 calculation",
  );
  const block = activation?.block ?? height;
  const code = await retry(() => rpc.getCode(multiSend, block));
  assert.equal(
    keccak256(code),
    multiSendHash,
    "Different MultiSendCallOnly code",
  );
  if (activation) {
    assert.ok(current > nonce, "Safe nonce did not advance");
    const { transaction, blockHash } = activation;
    assert.ok(
      events.every(
        (e) =>
          e.transaction === transaction &&
          e.block === block &&
          e.blockHash === blockHash,
      ),
      "Expected one atomic activation",
    );
    const included = { number: block, hash: blockHash };
    checkExecution(
      plan,
      transaction,
      included,
      await readExecution(rpc, transaction, included),
    );
  }
  return {
    fileSha256: sha256Hex(batch.bytes),
    nonce: nonce.toString(),
    safeTxHash: plan.hash,
    multiSend,
    multiSendHash,
    dataHash: keccak256(plan.args[2]),
    execution: activation?.transaction ?? null,
  };
}
