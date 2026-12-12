/**
 * `just test-seal-fork`: the hash-based SealPool stack on a local Anvil fork of Ethereum mainnet.
 *
 * Deploys an inactive pool on a chain-1 fork, then exercises the Ethereum profile's Safe listing
 * batch using fork-only owner approvals. Checks:
 *  - every runtime, the constraint stages and the deposit-address implementation included, is under
 *    EIP-170; every initcode under EIP-3860; every transaction under the 2^24 gas cap;
 *  - the pool's immutables name the deployed verifiers, hasher, Aave pool, WETH and manager, and
 *    the adapters name the pool;
 *  - every listed position is registered and WETH has no Aave position;
 *  - deposits of ETH into its idle and its Aave position (real Aave V3, WETH reserve) append notes,
 *    and `commitRoot` commits the root.
 * It prints the deploy gas per contract and writes the journal to .local/seal-pool-fork/.
 *
 * Real proofs: the committed fixtures (test/fixtures/seal/pool-real-p100t.json and
 * pool-consolidate-p100t.json) bind chain 31337, the pool address 0x…e4f001, mock tokens at
 * 0x…e4f00a/b and a mock Aave pool. Every proof's context and scope bind the pool's address, so they
 * cannot settle on a deployment at another address; the forge suites SealPoolReal and
 * SealPoolConsolidateReal settle them, and `just test-pool-e2e` proves fresh ones against an Anvil
 * deployment.
 *
 * Upstream RPC: `ETHEREUM_MAINNET_RPC`, else the Ethereum profile's `publicRpc`.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  Contract,
  Interface,
  JsonRpcProvider,
  JsonRpcSigner,
  Wallet,
  ZeroAddress,
  ZeroHash,
  concat,
  dataLength,
  keccak256,
  parseEther,
  solidityPacked,
  zeroPadValue,
  toQuantity,
} from "ethers";
import { redactUrl, resolveAnvil, startAnvil } from "../../lib/deploy-chain.ts";
import type { BatchFile } from "../../lib/deploy-plan.ts";
import { ethereumListingBatch } from "../../lib/ethereum-listings.ts";
import { freePort } from "../../lib/local-postgres.ts";
import { MAINNET, devKey } from "../../lib/position-fork.ts";
import {
  MAX_RUNTIME_BYTES,
  MAX_TRANSACTION_GAS,
  deploySealPool,
  registerTestPositions,
  sealListings,
  sealPositionId,
  sealPositions,
} from "../../lib/seal-deployment.ts";
import { readSealArtifact } from "../../lib/seal-artifacts.ts";

const root = process.cwd();
const directory = resolve(root, ".local/seal-pool-fork");
const profile = JSON.parse(
  await readFile(
    "seal-pool/packages/contracts/deployments/profiles/ethereum.json",
    "utf8",
  ),
);
const upstream = process.env.ETHEREUM_MAINNET_RPC ?? profile.publicRpc;
const source = new JsonRpcProvider(upstream, 1, {
  staticNetwork: true,
  batchMaxCount: 1,
});
const { values } = parseArgs({ options: { block: { type: "string" } } });
const forkBlock =
  values.block === undefined
    ? (await source.getBlockNumber()) - 2
    : Number(values.block);
assert.ok(
  Number.isSafeInteger(forkBlock) && forkBlock > 0,
  "Invalid fork block",
);
source.destroy();
const home = join(directory, "anvil-home");
await mkdir(home, { recursive: true, mode: 0o700 });
const anvil = await startAnvil({
  ...resolveAnvil(),
  forkUrl: upstream,
  forkBlock,
  hardfork: profile.deployment.hardfork,
  chainId: 1,
  port: await freePort(),
  extraArgs: ["--silent"],
  env: { PATH: process.env.PATH, HOME: home },
});
const rpc = new JsonRpcProvider(anvil.url, 1, {
  staticNetwork: true,
  cacheTimeout: -1,
});
rpc.pollingInterval = 100;
try {
  console.log(
    `Anvil ${anvil.version} forked block ${forkBlock} from ${redactUrl(upstream)}`,
  );
  // The public test key carries an EIP-7702 delegation on mainnet; here it is a plain, funded EOA.
  const deployer = new Wallet(devKey(0)).address;
  await rpc.send("anvil_setCode", [deployer, "0x"]);
  await rpc.send("anvil_setBalance", [
    deployer,
    toQuantity(parseEther("10000")),
  ]);

  const signer = await rpc.getSigner(0);
  const manager = profile.authorities.poolManager;
  assert.notEqual(deployer, manager);
  await assert.rejects(
    deploySealPool(rpc, signer, root, { poolManager: deployer }, () =>
      assert.fail("Unexpected transaction"),
    ),
    /Pool manager differs from the Ethereum profile/,
  );
  const { contracts, journal, config } = await deploySealPool(
    rpc,
    signer,
    root,
    {
      poolManager: manager,
      aavePool: MAINNET.aavePool,
      weth: MAINNET.weth,
    },
    async (name, kind, tx) => {
      assert.equal(
        kind,
        "deploy",
        "Deployment must leave every position closed",
      );
      const receipt = await (await signer.sendTransaction(tx)).wait();
      assert.ok(receipt && receipt.status === 1, name);
      return receipt;
    },
  );

  // Reconcile the journal with the chain at creation, including contracts born inside a constructor.
  assert.equal(Object.keys(config.codeHashes).length, journal.length);
  for (const entry of journal) {
    const code = await rpc.getCode(entry.address, entry.block);
    assert.notEqual(code, "0x", entry.name);
    assert.equal(dataLength(code), entry.runtimeBytes, entry.name);
    assert.equal(keccak256(code), entry.codeHash, entry.name);
    assert.equal(config.codeHashes[entry.address], entry.codeHash, entry.name);
    assert.ok(entry.runtimeBytes <= MAX_RUNTIME_BYTES, entry.name);
    if (entry.createdBy) {
      const parent = journal.find(({ name }) => name === entry.createdBy);
      assert.ok(parent && parent.gas !== null, entry.name);
      assert.equal(entry.hash, parent.hash, entry.name);
      assert.equal(entry.block, parent.block, entry.name);
      assert.equal(entry.gas, null, entry.name);
      continue;
    }
    const receipt = await rpc.getTransactionReceipt(entry.hash);
    assert.ok(receipt, entry.name);
    assert.equal(receipt.contractAddress, entry.address, entry.name);
    assert.equal(receipt.blockNumber, entry.block, entry.name);
    assert.equal(receipt.gasUsed.toString(), entry.gas, entry.name);
    assert.ok(receipt.gasUsed < MAX_TRANSACTION_GAS, entry.name);
    const creation = await receipt.getTransaction();
    assert.equal(dataLength(creation.data), entry.initcodeBytes, entry.name);
  }
  for (const name of [
    "TransactConstraintsP100T",
    "ConsolidateConstraintsP100T",
    "SealDepositAddress",
    "RootVerifierTransact16P100",
    "BatchSettlement",
    "CallAdapter",
  ])
    assert.ok(
      journal.some((entry) => entry.name === name),
      `${name} not in the journal`,
    );

  // Immutables.
  const abi = async (name: string) => (await readSealArtifact(root, name)).abi;
  const pool = new Contract(contracts.pool, await abi("SealPool"), rpc);
  assert.equal(await pool.verifier(), contracts.transactVerifier);
  assert.equal(await pool.consolidateVerifier(), contracts.consolidateVerifier);
  assert.equal(await pool.rootVerifier(), contracts.rootVerifier);
  const settlement = new Contract(
    contracts.rootVerifier,
    await abi("BatchSettlement"),
    rpc,
  );
  assert.equal(
    await settlement.aggregateVerifier(),
    contracts.aggregateVerifier,
  );
  assert.equal(await pool.hasher(), contracts.hasher);
  assert.equal(await pool.aavePool(), MAINNET.aavePool);
  assert.equal(await pool.weth(), MAINNET.weth);
  const managerReadback = await pool.POOL_MANAGER();
  assert.equal(managerReadback, manager);
  assert.equal(config.poolManager, managerReadback);
  for (const [name, address] of [
    ["IntentAdapter", contracts.intentAdapter],
    ["RfqAdapter", contracts.rfqAdapter],
    ["DepositAdapter", contracts.depositAdapter],
    ["CallAdapter", contracts.callAdapter],
    ["ConvertAdapter", contracts.convertAdapter],
    ["SealDepositAddressFactory", contracts.depositAddressFactory],
  ] as const)
    assert.equal(
      await new Contract(address, await abi(name), rpc).pool(),
      contracts.pool,
      name,
    );
  assert.equal(
    await new Contract(
      contracts.routeSolver,
      await abi("SealRouteSolver"),
      rpc,
    ).adapter(),
    contracts.intentAdapter,
  );

  const positions = sealPositions(sealListings(profile.assets, MAINNET.weth));
  await assert.rejects(
    registerTestPositions(pool, [], () => assert.fail("Unexpected listing")),
    /Use the Safe listing batch on Ethereum/,
  );
  const registered = pool.filters.PositionRegistered();
  assert.deepEqual(config.positions, []);
  assert.deepEqual(
    await pool.queryFilter(registered, config.deploymentBlock),
    [],
  );
  const writer = pool.connect(signer) as Contract;
  const pre = zeroPadValue("0x01", 32); // A canonical nonzero precommitment.
  const amount = parseEther("1");
  await assert.rejects(
    writer.deposit.staticCall(ZeroAddress, amount, pre, 0, ZeroHash, {
      value: amount,
    }),
    { data: pool.interface.encodeErrorResult("PositionNotRegistered", []) },
  );
  await assert.rejects(writer.registerPosition.staticCall(ZeroAddress, 0), {
    data: pool.interface.encodeErrorResult("NotPoolManager", [deployer]),
  });

  await assert.rejects(
    ethereumListingBatch(rpc, { ...config, codeHashes: {} }),
    /Pool runtime differs/,
  );
  const deploymentFile = join(directory, "inactive-pool.json");
  await writeFile(
    deploymentFile,
    JSON.stringify({ sealPool: config }, null, 2) + "\n",
  );
  const batch: BatchFile = JSON.parse(
    execFileSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "scripts/deploy/ethereum-listings.ts",
        "--deployment",
        deploymentFile,
      ],
      {
        encoding: "utf8",
        env: { ...process.env, ETHEREUM_MAINNET_RPC: anvil.url },
      },
    ),
  );
  assert.equal(batch.meta.createdFromSafeAddress, manager);
  assert.equal(batch.chainId, "1");
  assert.deepEqual(await ethereumListingBatch(rpc, config, true), batch);
  const subcalls = batch.transactions.map(
    ({ to, value, contractMethod, contractInputsValues }) => {
      assert.equal(to, contracts.pool);
      assert.equal(value, "0");
      const data = pool.interface.encodeFunctionData(
        contractMethod.name,
        contractMethod.inputs.map(({ name }) => contractInputsValues[name]),
      );
      return solidityPacked(
        ["uint8", "address", "uint256", "uint256", "bytes"],
        [0, to, value, dataLength(data), data],
      );
    },
  );
  // Safe's canonical 1.5.0 MultiSendCallOnly, from safe-deployments/src/assets/v1.5.0.
  const multiSend = "0xA83c336B20401Af773B6219BA5027174338D1836";
  assert.equal(
    keccak256(await rpc.getCode(multiSend)),
    "0xcdbdcec38d2f1c7d961b0029ff8416b7e86e9974d6f0e9c9580c7d17fcfb6663",
  );
  const data = new Interface(["function multiSend(bytes)"]).encodeFunctionData(
    "multiSend",
    [concat(subcalls)],
  );
  const safe = new Contract(
    manager,
    [
      "function nonce() view returns (uint256)",
      "function getOwners() view returns (address[])",
      "function getThreshold() view returns (uint256)",
      "function getTransactionHash(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,uint256) view returns (bytes32)",
      "function approveHash(bytes32)",
      "function execTransaction(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,bytes) payable returns (bool)",
    ],
    signer,
  );
  const action = [multiSend, 0, data, 1, 0, 0, 0, ZeroAddress, ZeroAddress];
  const safeTxHash = await safe.getTransactionHash(
    ...action,
    await safe.nonce(),
  );
  const threshold = Number(await safe.getThreshold());
  const owners = Array.from<string>(await safe.getOwners())
    .slice(0, threshold)
    .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
  for (const owner of owners) {
    await rpc.send("anvil_impersonateAccount", [owner]);
    await rpc.send("anvil_setBalance", [owner, toQuantity(parseEther("1"))]);
    const approver = safe.connect(new JsonRpcSigner(rpc, owner)) as Contract;
    assert.equal(
      (await (await approver.approveHash(safeTxHash)).wait()).status,
      1,
    );
    await rpc.send("anvil_stopImpersonatingAccount", [owner]);
  }
  // Safe checks the onchain approvals for these owners in ascending address order.
  const approvals = concat(
    owners.map((owner) => concat([zeroPadValue(owner, 32), ZeroHash, "0x01"])),
  );
  const activation = await (
    await safe.execTransaction(...action, approvals)
  ).wait();
  assert.equal(activation.status, 1);
  const events = await pool.queryFilter(
    registered,
    config.deploymentBlock,
    activation.blockNumber,
  );
  assert.deepEqual(
    events.map((event) => pool.interface.parseLog(event)!.args.positionId),
    positions.map((position) => BigInt(position.id)),
  );
  for (const position of positions)
    assert.equal(await pool.registered(position.id), true);
  // The full listing and the pending-only path both stop once activation is complete.
  await assert.rejects(ethereumListingBatch(rpc, config), /already listed/);
  await assert.rejects(
    ethereumListingBatch(rpc, config, true),
    /Empty Safe batch/,
  );
  assert.equal(
    await pool.registered(sealPositionId(MAINNET.weth, "aave")),
    false,
  );
  const ethModes = positions
    .filter((p) => p.token === ZeroAddress)
    .map((p) => p.mode);
  assert.ok(ethModes.includes("idle"));
  const deposits: Record<string, string> = {};
  const depositTransactions: Record<string, string> = {};
  for (const mode of ethModes) {
    const receipt = await (
      await writer.deposit(
        ZeroAddress,
        amount,
        pre,
        mode === "idle" ? 0 : 1,
        ZeroHash,
        {
          value: amount,
        },
      )
    ).wait();
    assert.equal(receipt.status, 1);
    const id = sealPositionId(ZeroAddress, mode);
    assert.ok((await pool.totalShares(id)) > 0n, `ETH ${mode} shares`);
    deposits[`ETH ${mode}`] = receipt.gasUsed.toString();
    depositTransactions[`ETH ${mode}`] = receipt.hash;
  }
  assert.equal(await pool.nextIndex(), BigInt(ethModes.length));
  const committed = await (await writer.commitRoot()).wait();
  const root_ = await pool.currentRoot();
  assert.equal(await pool.knownRoot(root_), true);
  deposits.commitRoot = committed.gasUsed.toString();

  const gas = journal
    .filter((entry) => entry.gas !== null)
    .reduce((sum, entry) => sum + BigInt(entry.gas!), 0n);
  console.log("\nDeploy gas per contract (runtime bytes; EIP-170 margin):");
  for (const entry of journal)
    console.log(
      `  ${entry.name.padEnd(28)} ${(entry.gas === null ? `(in ${entry.createdBy})` : Number(entry.gas).toLocaleString()).padStart(30)}  ${entry.runtimeBytes.toLocaleString().padStart(7)} B  ${(MAX_RUNTIME_BYTES - entry.runtimeBytes).toLocaleString().padStart(6)}`,
    );
  console.log(`  ${"total".padEnd(28)} ${gas.toLocaleString().padStart(30)}`);
  console.log(
    `  Safe activation of ${positions.length} positions: ${activation.gasUsed} gas`,
  );
  console.log(
    `  ${Object.entries(deposits)
      .map(([name, used]) => `${name}: ${Number(used).toLocaleString()}`)
      .join("; ")}`,
  );
  await writeFile(
    join(directory, "deployment.json"),
    JSON.stringify(
      {
        forkBlock,
        journal,
        forkBlockHash: (await rpc.getBlock(forkBlock))!.hash,
        managerReadback,
        activation: { safeTxHash, receipt: activation.toJSON(), positions },

        deposits,
        depositTransactions,
        sealPool: { ...config, positions },
      },
      null,
      2,
    ) + "\n",
  );
  console.log(
    `\nSealPool stack on the fork: ${journal.length} contracts, ${positions.length} positions. Journal: ${join(directory, "deployment.json")}`,
  );
} finally {
  rpc.destroy();
  await anvil.stop();
}
