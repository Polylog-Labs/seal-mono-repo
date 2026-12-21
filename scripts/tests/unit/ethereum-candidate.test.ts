import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import {
  Interface,
  Transaction,
  Wallet,
  getCreateAddress,
  AbiCoder,
  concat,
  getAddress,
  keccak256,
  ZeroAddress,
} from "ethers";
import profile from "../../../seal-pool/packages/contracts/deployments/profiles/ethereum.json" with { type: "json" };
import {
  ethereumLaunchPositions,
  ethereumWeth,
} from "../../lib/ethereum-listings.ts";
import { ethereumPlanSha256 } from "../../lib/ethereum-creations.ts";
import {
  candidateInventory,
  commonBlock,
  listedPosition,
  endpoints,
} from "../../release/ethereum-candidate.ts";
import {
  constructors,
  checkSignedCreation,
  checkInitcode,
} from "../../release/ethereum-creations.ts";

test("live deployment evidence needs distinct HTTPS hosts and their common finalized history", () => {
  const a = "https://first.example/path";
  const b = "https://second.example";
  const local = "http://127.0.0.1:8545";
  assert.deepEqual(endpoints(false, a, b), [a, b]);
  assert.deepEqual(endpoints(true, local), [local]);
  assert.throws(() => endpoints(true, a));
  for (const other of [
    undefined,
    a + "/different",
    "https://first.example./other",
    "https://localhost.",
    "http://second.example",
    "https://localhost:9545",
    local,
  ])
    assert.throws(() => endpoints(false, a, other));
  const heads = [
    { number: 900, hash: "a" },
    { number: 901, hash: "b" },
  ];
  assert.equal(commonBlock(heads), 900);
  assert.equal(commonBlock(heads, 899), 899);
  for (const block of [901, 0, -1, NaN, 900.1])
    assert.throws(() => commonBlock(heads, block));
});

test("a valid code hash cannot stand in for the reviewed constructor arguments", () => {
  const code = "0x60ff6001",
    pin = keccak256(code);
  const args = [profile.authorities.poolManager, ethereumWeth];
  const encode = (a: string[]) =>
    AbiCoder.defaultAbiCoder().encode(
      a.map(() => "address"),
      a,
    );
  const data = concat([code, encode(args)]);
  checkInitcode(data, pin, args);
  checkInitcode(code, pin, []);
  assert.throws(
    () => checkInitcode(data, pin, args.slice().reverse()),
    /argument/,
  );
  for (const bad of [
    "0x",
    code,
    data.slice(0, -2),
    data + "00",
    concat(["0x6100", encode(args)]),
  ])
    assert.throws(() => checkInitcode(bad, pin, args), /hash/);
});

function example() {
  // Reuse only the public staging record's CREATE relationships. No live
  // Ethereum deployment or signatures are assumed in this fixture.
  const read = (name: string) =>
    JSON.parse(
      readFileSync(
        new URL("../../../config/sepolia/" + name, import.meta.url),
        "utf8",
      ),
    );
  const source = read("deployment-receipts.json");
  const wallet = read("testnet-config.json").sealPool;
  const commit = "b".repeat(40);
  const transactions = source.transactions.filter((tx: { step: string }) =>
    Object.hasOwn(profile.deployment.creationCodeHashes, tx.step),
  );
  const hashes = new Set(transactions.map((tx: { hash: string }) => tx.hash));
  const contracts = source.contracts.filter((c: { hash: string }) =>
    hashes.has(c.hash),
  );
  const codeHashes = Object.fromEntries(
    contracts.map((c: { address: string; codeHash: string }) => [
      c.address,
      c.codeHash,
    ]),
  );
  const poolManager = profile.authorities.poolManager;
  return {
    config: {
      ...wallet,
      chainId: 1,
      poolManager,
      weth: ethereumWeth,
      aavePool: profile.aavePool,
      positions: [],
      codeHashes,
    },
    receipts: {
      ...source,
      deployer: profile.authorities.deployer,
      chainId: 1,
      transactions,
      contracts,
      pool: wallet.pool,
    },
    release: {
      commit,
      deployer: profile.authorities.deployer,
      poolManager,
      chainId: 1,
      target: "ethereum",
      planSha256: ethereumPlanSha256(commit),
      creationCount: transactions.length,
      dependencyCount: Object.keys(profile.deployment.codeHashes.contracts)
        .length,
      positions: ethereumLaunchPositions().length,
    },
  };
}

test("the role map accounts for every named creation and constructor-created child", () => {
  const candidate = example();
  const { byName, roles } = candidateInventory(candidate, "ethereum");
  assert.equal(byName.size, 21);
  const args = constructors((name) => getAddress(byName.get(name)!.address));
  assert.deepEqual(
    Object.keys(args).sort(),
    Object.keys(profile.deployment.creationCodeHashes).sort(),
  );
  assert.deepEqual(args.SealPool, [
    roles.transactVerifier,
    roles.hasher,
    profile.aavePool,
    ethereumWeth,
    roles.rootVerifier,
    roles.consolidateVerifier,
    profile.authorities.poolManager,
  ]);
  assert.deepEqual(args.SealRouteSolver, [roles.intentAdapter]);
  assert.deepEqual(args.SealDepositAddressFactory, [roles.pool]);
  for (const change of [
    (c) => {
      c.release.commit = "c".repeat(40);
    },
    (c) => {
      c.release.target = "fork-0x01";
    },
    (c) => {
      c.receipts.deployer = ZeroAddress;
    },
    (c) => {
      c.release.deployer = ZeroAddress;
    },
    (c) => {
      c.release.positions -= 1;
    },
    (c) => {
      c.config.poolManager = ZeroAddress;
    },
    (c) => {
      c.config.fromBlock += 1;
    },
    (c) => {
      c.config.codeHashes = {};
    },
    (c) => {
      c.config.intentAdapter = roles.rfqAdapter;
    },
    (c) => {
      c.receipts.contracts.pop();
    },
    (c) => {
      c.receipts.transactions.pop();
    },
    (c) => {
      c.receipts.transactions[0].hash = c.receipts.transactions[1].hash;
    },
    (c) => {
      c.receipts.transactions[0].address = roles.pool;
    },
    (c) => {
      c.receipts.transactions[0].gasUsed = "0";
    },
    (c) => {
      c.receipts.contracts.find(
        (r: { createdBy?: string }) => r.createdBy,
      ).createdBy = "SealPool";
    },
  ] satisfies ((c: ReturnType<typeof example>) => void)[]) {
    const altered = example();
    change(altered);
    assert.throws(() => candidateInventory(altered, "ethereum"));
  }
});

test("bind the signed creation to the deployer, address, chain, value and hash", async () => {
  const signer = Wallet.createRandom();
  const from = signer.address;
  const creation = {
    chainId: 1n,
    type: 2,
    nonce: 3,
    data: "0x6000",
    gasLimit: 120000n,
    maxFeePerGas: 15n,
    maxPriorityFeePerGas: 1n,
  };
  const address = getCreateAddress({ from, nonce: creation.nonce });
  const signed = Transaction.from(await signer.signTransaction(creation));
  checkSignedCreation(signed, signed.hash!, from, address);
  assert.throws(() => checkSignedCreation(signed, "0x", from, address));
  assert.throws(() =>
    checkSignedCreation(signed, signed.hash!, ZeroAddress, address),
  );
  assert.throws(() =>
    checkSignedCreation(signed, signed.hash!, from, ZeroAddress),
  );
  for (const change of [
    { chainId: 2n },
    { value: 1n },
    { to: address },
    { nonce: 5 },
    { gasLimit: 1n << 50n },
  ]) {
    const altered = Transaction.from(
      await signer.signTransaction({ ...creation, ...change }),
    );
    assert.throws(() =>
      checkSignedCreation(altered, altered.hash!, from, address),
    );
  }
});

test("position registrations bind every log to the reviewed asset and mode", () => {
  const events = new Interface([
    "event PositionRegistered(uint256 indexed positionId, address indexed token, uint256 mode)",
  ]);
  const registered = events.getEvent("PositionRegistered")!;
  const emit = (id: string, token: string, mode: number) =>
    events.encodeEventLog(registered, [id, token, mode]);
  for (const position of ethereumLaunchPositions()) {
    const { id, token } = position;
    const mode = position.mode === "aave" ? 1 : 0;
    const log = emit(id, token, mode);
    assert.deepEqual(listedPosition(log), position);
    for (const bad of [
      emit(id, profile.aavePool, mode),
      emit(id, token, 1 - mode),
      emit("7", token, mode),
      { ...log, data: log.data + "00" },
      { ...log, topics: [...log.topics, log.topics[0]] },
    ])
      assert.throws(() => listedPosition(bad));
  }
});

test("the CLI rejects historical rehearsal calls and keeps failures private", () => {
  const cli = fileURLToPath(
    new URL("../../release/ethereum-candidate.ts", import.meta.url),
  );
  for (const [args, expected] of [
    [["--rehearsal", "--block", "1234"], "parsing options"],
    [[], "reading the original deployment candidate"],
  ] as const) {
    const result = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        cli,
        "--candidate",
        "missing-private-location/record",
        ...args,
      ],
      {
        encoding: "utf8",
        env: { ETHEREUM_MAINNET_RPC: "http://localhost/hidden-credential" },
      },
    );
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.ok(result.stderr.includes(expected));
    assert.doesNotMatch(result.stderr, /private-location|hidden-credential/);
  }
});
