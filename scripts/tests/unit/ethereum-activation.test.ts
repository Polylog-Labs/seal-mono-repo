import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  Interface,
  JsonRpcProvider,
  Transaction,
  TypedDataEncoder,
  Wallet,
  ZeroAddress,
  ZeroHash,
  concat,
  dataLength,
  getAddress,
  hexlify,
  solidityPacked,
  toQuantity,
  type TransactionRequest,
} from "ethers";
import profile from "../../../seal-pool/packages/contracts/deployments/profiles/ethereum.json" with { type: "json" };
import {
  ethereumLaunchPositions,
  listingFile,
} from "../../lib/ethereum-listings.ts";
import {
  checkExecution,
  launchAction,
  launchNonce,
  readExecution,
  type ExecutionReceipt,
} from "../../release/ethereum-activation.ts";

const positions = ethereumLaunchPositions();
const pool = getAddress("0x1111111111111111111111111111111111111111");
const manager = getAddress(profile.authorities.poolManager);
const file = listingFile(pool, manager, positions);
const encode = (v: unknown) => Buffer.from(JSON.stringify(v, null, 2) + "\n");
const bytes = encode(file);
const nonce = 11n;
const plan = launchAction(pool, bytes, nonce);

test("the public file must be the exact original launch file for this pool", () => {
  assert.equal(file.transactions.length, 12);
  // Reject both the old seven calls and the intermediate nine-call rehearsal.
  const previous = positions.filter(
    (p) => p.symbol !== "EURC" && !(p.symbol === "wstETH" && p.mode === "aave"),
  );
  const earlier = listingFile(
    pool,
    manager,
    previous.filter(
      (p) => p.mode !== "idle" || !["USDC", "USDT"].includes(p.symbol),
    ),
  );
  assert.equal(previous.length, 9);
  assert.equal(earlier.transactions.length, 7);
  const validChecksum = listingFile(pool, manager, positions.slice(1));
  const wrongOrder = listingFile(pool, manager, [...positions].reverse());
  const otherManager = listingFile(pool, pool, positions);
  const duplicate = Buffer.from(
    bytes.toString().replace('"chainId":', '"chainId": "2", "chainId":'),
  );
  assert.deepEqual(JSON.parse(duplicate.toString()), file);
  for (const altered of [
    encode({ ...file, chainId: "2" }),
    encode(otherManager),
    encode(earlier),
    encode(listingFile(pool, manager, previous)),
    encode(validChecksum),
    encode(wrongOrder),
    duplicate,
    encode({
      ...file,
      transactions: [...file.transactions, file.transactions[0]],
    }),
    encode({
      ...file,
      transactions: file.transactions.map((tx, i) =>
        i === 1 ? { ...tx, value: "1" } : tx,
      ),
    }),
  ])
    assert.throws(
      () => launchAction(pool, altered, nonce),
      /Different Safe launch file/,
    );
  assert.throws(() => launchAction(manager, bytes, nonce));
  assert.notEqual(launchAction(pool, bytes, nonce + 1n).hash, plan.hash);
});

test("the Safe nonce is read on chain before approval and must be supplied for confirmation", () => {
  assert.equal(launchNonce(false, "batch"), undefined);
  assert.equal(launchNonce(true, undefined), undefined);
  assert.equal(launchNonce(true, "batch", "0"), 0n);
  assert.equal(
    launchNonce(true, "batch", "9007199254740993"),
    9007199254740993n,
  );
  for (const input of [
    undefined,
    "-1",
    "0x1",
    "1e2",
    "001",
    "",
    " ",
    "1.0",
    (2n ** 256n).toString(),
  ])
    assert.throws(() => launchNonce(true, "batch", input));
  assert.throws(() => launchNonce(false, "batch", "11"));
  assert.throws(() => launchNonce(true, undefined, "11"));
  assert.throws(() => launchNonce(true, "", "11"));
});

const safe = new Interface([
  "function execTransaction(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,bytes) payable returns (bool)",
  "event ExecutionSuccess(bytes32 indexed txHash,uint256 payment)",
]);
const success = (hash: string, payment = 0n) => ({
  address: manager,
  ...safe.encodeEventLog(safe.getEvent("ExecutionSuccess")!, [hash, payment]),
});
const fields = [
  ["to", "address"],
  ["value", "uint256"],
  ["data", "bytes"],
  ["operation", "uint8"],
  ["safeTxGas", "uint256"],
  ["baseGas", "uint256"],
  ["gasPrice", "uint256"],
  ["gasToken", "address"],
  ["refundReceiver", "address"],
];
const safeTxHash = (values: unknown[]) =>
  TypedDataEncoder.hash(
    { chainId: 1, verifyingContract: manager },
    {
      SafeTx: [...fields, ["nonce", "uint256"]].map(([name, type]) => ({
        name,
        type,
      })),
    },
    {
      ...Object.fromEntries(fields.map(([name], i) => [name, values[i]])),
      nonce,
    },
  );

const included = { number: 21_000_000, hash: "0x" + "ab".repeat(32) };
/** Answers raw JSON-RPC results, as a node returns them. Any other read, such
 * as the outer transaction itself, fails the test. */
const replay = (answers: Record<string, unknown>) => {
  const rpc = new JsonRpcProvider(undefined, 1, { staticNetwork: true });
  rpc.send = async (method) => {
    assert.ok(method in answers, "Unexpected read: " + method);
    return answers[method];
  };
  return rpc;
};
const rawReceipt = (
  outer: { type: number; hash: string; from: string; to: string },
  logs: { address: string; topics: readonly string[]; data: string }[],
) => ({
  transactionHash: outer.hash,
  transactionIndex: "0x1",
  blockHash: included.hash,
  blockNumber: toQuantity(included.number),
  from: outer.from,
  to: outer.to,
  cumulativeGasUsed: "0x61a80",
  gasUsed: "0x30d40",
  effectiveGasPrice: outer.type === 126 ? "0x0" : "0x32",
  contractAddress: null,
  logs: logs.map((log, index) => ({
    ...log,
    blockHash: included.hash,
    blockNumber: toQuantity(included.number),
    transactionHash: outer.hash,
    transactionIndex: "0x1",
    logIndex: toQuantity(index),
    removed: false,
  })),
  logsBloom: "0x" + "00".repeat(256),
  status: "0x1",
  type: toQuantity(outer.type),
  // A deposit receipt also carries its nonce and receipt version.
  ...(outer.type === 126
    ? { depositNonce: "0x5", depositReceiptVersion: "0x1" }
    : {}),
});
const rawBlock = (transactions: string[]) => ({
  hash: included.hash,
  parentHash: ZeroHash,
  number: toQuantity(included.number),
  timestamp: "0x6763a6a0",
  nonce: "0x0000000000000000",
  difficulty: "0x0",
  gasLimit: "0x3938700",
  gasUsed: "0x61a80",
  miner: ZeroAddress,
  extraData: "0x",
  baseFeePerGas: "0x1",
  stateRoot: ZeroHash,
  receiptsRoot: ZeroHash,
  mixHash: ZeroHash,
  transactions,
});

test("pack only the ordered zero-value registration calls and bind every Safe field", async () => {
  // Independently reconstruct the import using the SDK ABI and the Builder's
  // input order. The approval checker uses the profile's numeric position IDs.
  const seal = new Interface(
    JSON.parse(
      readFileSync(
        new URL(
          "../../../seal-pool/packages/sdk/src/abi/SealPool.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ),
  );
  const calls = file.transactions.map((tx) => {
    const data = seal.encodeFunctionData(
      tx.contractMethod.name,
      tx.contractMethod.inputs.map((v) => tx.contractInputsValues[v.name]),
    );
    return solidityPacked(
      ["uint8", "address", "uint256", "uint256", "bytes"],
      [0, tx.to, tx.value, dataLength(data), data],
    );
  });
  const data = new Interface(["function multiSend(bytes)"]).encodeFunctionData(
    "multiSend",
    [concat(calls)],
  );
  const args = [
    "0xA83c336B20401Af773B6219BA5027174338D1836",
    0n,
    data,
    1,
    0n,
    0n,
    0n,
    ZeroAddress,
    ZeroAddress,
    hexlify(new Uint8Array(65)),
  ];
  const listings = positions.map(({ id, token, mode }) => ({
    address: pool,
    ...seal.encodeEventLog(seal.getEvent("PositionRegistered")!, [
      id,
      token,
      mode === "idle" ? 0 : 1,
    ]),
  }));
  const logs = [...listings, success(plan.hash)];
  const transaction = "0x" + "cd".repeat(32);
  const receipt = (
    events: ExecutionReceipt["logs"],
    change: Partial<ExecutionReceipt> = {},
  ): ExecutionReceipt => ({
    hash: transaction,
    status: 1,
    blockNumber: included.number,
    blockHash: included.hash,
    logs: events,
    ...change,
  });
  checkExecution(plan, transaction, included, receipt(logs));
  // Only the successful receipt of this transaction in this block counts.
  for (const change of [
    { hash: ZeroHash },
    { status: 0 },
    { status: null },
    { blockNumber: included.number + 1 },
    { blockHash: ZeroHash },
  ])
    assert.throws(
      () => checkExecution(plan, transaction, included, receipt(logs, change)),
      /Different activation receipt/,
    );
  for (const events of [
    [],
    listings,
    logs.slice(1),
    [logs[0], ...logs],
    [...listings.toReversed(), success(plan.hash)],
    logs.with(0, { ...logs[0], address: manager }),
    logs.with(1, { ...logs[1], data: "0x" }),
    [...logs, success(plan.hash)],
    [...listings, success(ZeroHash)],
    [...listings, success(plan.hash, 1n)],
    [...listings, { ...success(plan.hash), address: pool }],
  ])
    assert.throws(() =>
      checkExecution(plan, transaction, included, receipt(events)),
    );
  // The Safe logs the hash of every reviewed field and the nonce on success.
  assert.deepEqual([...plan.args], args.slice(0, 9));
  assert.equal(safeTxHash(args), plan.hash);
  for (const [index, field] of [
    pool,
    1n,
    "0x1234",
    0,
    1n,
    1n,
    1n,
    pool,
    pool,
  ].entries()) {
    const changed = safeTxHash(args.with(index, field));
    assert.notEqual(changed, plan.hash);
    assert.throws(() =>
      checkExecution(
        plan,
        transaction,
        included,
        receipt([...listings, success(changed)]),
      ),
    );
  }
});

test("an activation is accepted on its receipt and the Safe's log, whatever the outer transaction", async (t) => {
  // An owner's contract wallet, a relay or an outsider's forwarder can call
  // execTransaction. The outer transaction can also be a legacy one without a
  // chain ID or, on Base, a deposit from Ethereum (type 0x7e) without a
  // signature. Its receipt still carries the Safe's success log for the
  // reviewed hash and the ordered listings, and the block includes it.
  const seal = new Interface([
    "event PositionRegistered(uint256 indexed positionId,address indexed token,uint256 mode)",
  ]);
  const logs = [
    ...positions.map(({ id, token, mode }) => ({
      address: pool,
      ...seal.encodeEventLog(seal.getEvent("PositionRegistered")!, [
        id,
        token,
        mode === "idle" ? 0 : 1,
      ]),
    })),
    success(plan.hash),
  ];
  const execute = safe.encodeFunctionData("execTransaction", [
    ...plan.args,
    hexlify(new Uint8Array(65)),
  ]);
  const forwarder = getAddress("0x2222222222222222222222222222222222222222");
  const signer = Wallet.createRandom();
  const sign = async (tx: TransactionRequest) =>
    Transaction.from(await signer.signTransaction(tx));
  const fees = {
    gasLimit: 900000n,
    maxFeePerGas: 50n,
    maxPriorityFeePerGas: 3n,
  };
  const relayed = await Promise.all(
    [
      { to: forwarder, data: execute },
      { to: forwarder, data: concat(["0xdeadbeef", execute]) },
      { to: manager, data: execute, value: 1n },
      { to: manager, data: execute + "00" },
    ].map((tx) => sign({ type: 2, chainId: 1, ...fees, ...tx })),
  );
  // A transaction parser recovers no chain ID from a legacy signature without
  // EIP-155, and it rejects a deposit outright.
  const legacy = await sign({
    type: 0,
    to: manager,
    data: execute,
    gasLimit: 900000n,
    gasPrice: 50n,
  });
  assert.equal(legacy.chainId, 0n);
  assert.throws(
    () => Transaction.from({ type: 126, to: manager, data: execute }),
    /unsupported transaction type/,
  );
  const outers = [
    ...relayed.map((tx) => ({
      type: 2,
      hash: tx.hash!,
      from: tx.from!,
      to: tx.to!,
    })),
    { type: 0, hash: legacy.hash!, from: legacy.from!, to: manager },
    {
      type: 126,
      hash: "0x" + "7e".repeat(32),
      from: signer.address,
      to: manager,
    },
  ];
  const other = "0x" + "11".repeat(32);
  for (const outer of outers) {
    const rpc = replay({
      eth_getTransactionReceipt: rawReceipt(outer, logs),
      eth_getBlockByNumber: rawBlock([other, outer.hash]),
    });
    t.after(() => rpc.destroy());
    const read = await readExecution(rpc, outer.hash, included);
    checkExecution(plan, outer.hash, included, read);
    assert.throws(() =>
      checkExecution(plan, outer.hash, included, {
        ...read,
        logs: read.logs.slice(0, -1),
      }),
    );
  }
  // The receipt must exist, and the canonical block must hold the
  // transaction at the receipt's index.
  const deposit = outers.at(-1)!;
  for (const answers of [
    {
      eth_getTransactionReceipt: null,
      eth_getBlockByNumber: rawBlock([other, deposit.hash]),
    },
    {
      eth_getTransactionReceipt: rawReceipt(deposit, logs),
      eth_getBlockByNumber: rawBlock([deposit.hash, other]),
    },
    {
      eth_getTransactionReceipt: rawReceipt(deposit, logs),
      eth_getBlockByNumber: {
        ...rawBlock([other, deposit.hash]),
        hash: ZeroHash,
      },
    },
  ]) {
    const rpc = replay(answers);
    t.after(() => rpc.destroy());
    await assert.rejects(
      readExecution(rpc, deposit.hash, included),
      /Missing Safe transaction or receipt/,
    );
  }
});
