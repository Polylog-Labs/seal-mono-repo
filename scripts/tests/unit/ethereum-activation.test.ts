import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  Interface,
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
  const execution = (inputs: unknown[]) =>
    safe.encodeFunctionData("execTransaction", inputs);
  const base = {
    type: 2,
    chainId: 1,
    to: manager,
    value: 0n,
    gasLimit: 900000n,
    maxFeePerGas: 50n,
    maxPriorityFeePerGas: 3n,
    data: execution(args),
  };
  const signer = Wallet.createRandom();
  const sign = async (tx: typeof base) =>
    Transaction.from(await signer.signTransaction(tx));
  const signed = await sign(base);
  const listings = positions.map(({ id, token, mode }) => ({
    address: pool,
    ...seal.encodeEventLog(seal.getEvent("PositionRegistered")!, [
      id,
      token,
      mode === "idle" ? 0 : 1,
    ]),
  }));
  const logs = [...listings, success(plan.hash)];
  checkExecution(plan, signed, signed.hash!, logs);
  assert.throws(() => checkExecution(plan, signed, ZeroHash, logs));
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
    assert.throws(() => checkExecution(plan, signed, signed.hash!, events));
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
      checkExecution(plan, signed, signed.hash!, [
        ...listings,
        success(changed),
      ]),
    );
  }
  const otherChain = await sign({ ...base, chainId: 2 });
  assert.throws(
    () => checkExecution(plan, otherChain, otherChain.hash!, logs),
    /Different signed activation/,
  );
});

test("an activation that reaches the Safe through another contract is accepted on the Safe's log", async () => {
  // An owner's contract wallet, a relay or an outsider's forwarder can call
  // execTransaction. The outer transaction's target, value and calldata are
  // then not the Safe's. The receipt still carries the Safe's success log for
  // the reviewed hash and the ordered listings.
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
  for (const outer of [
    { to: forwarder, data: execute },
    { to: forwarder, data: concat(["0xdeadbeef", execute]) },
    { to: manager, data: execute, value: 1n },
    { to: manager, data: execute + "00" },
  ]) {
    const relayed = Transaction.from(
      await signer.signTransaction({
        type: 2,
        chainId: 1,
        value: 0n,
        gasLimit: 900000n,
        maxFeePerGas: 50n,
        maxPriorityFeePerGas: 3n,
        ...outer,
      }),
    );
    checkExecution(plan, relayed, relayed.hash!, logs);
    assert.throws(() =>
      checkExecution(plan, relayed, relayed.hash!, logs.slice(0, -1)),
    );
  }
});
