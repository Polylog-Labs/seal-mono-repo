/**
 * `just test-seal-fork`: the hash-based SealPool stack on a local Anvil fork of Ethereum mainnet.
 *
 * Deploys it as `just dev-fork` does (`deployLocalSealPool`, MIGRATION §9 order), lists the fork's
 * positions (idle, Aave where the reserve is live, ETH as the zero address), and checks:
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
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  Contract,
  JsonRpcProvider,
  Wallet,
  ZeroAddress,
  parseEther,
  toQuantity,
} from "ethers";
import { redactUrl, resolveAnvil, startAnvil } from "../../lib/deploy-chain.ts";
import { freePort } from "../../lib/local-postgres.ts";
import {
  FORK_ASSETS,
  FORK_CHAIN_ID,
  MAINNET,
  aaveReserve,
  devKey,
} from "../../lib/position-fork.ts";
import {
  MAX_RUNTIME_BYTES,
  MAX_TRANSACTION_GAS,
  deployLocalSealPool,
  sealListings,
  sealPositionId,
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
const forkBlock = (await source.getBlockNumber()) - 2;
source.destroy();
const home = join(directory, "anvil-home");
await mkdir(home, { recursive: true, mode: 0o700 });
const anvil = await startAnvil({
  ...resolveAnvil(),
  forkUrl: upstream,
  forkBlock,
  hardfork: profile.deployment.hardfork,
  chainId: FORK_CHAIN_ID,
  port: await freePort(),
  extraArgs: ["--silent"],
  env: { PATH: process.env.PATH, HOME: home },
});
const rpc = new JsonRpcProvider(anvil.url, FORK_CHAIN_ID, {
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

  const assets = await Promise.all(
    FORK_ASSETS.map(async (asset) => ({
      symbol: asset.symbol,
      address: asset.address,
      decimals: asset.decimals,
      modes: (await aaveReserve(rpc, MAINNET.aavePool, asset.address)).live
        ? (["idle", "aave"] as const)
        : (["idle"] as const),
    })),
  );
  const listings = sealListings(assets, MAINNET.weth);
  const deployed = await deployLocalSealPool(rpc, root, {
    listings,
    aavePool: MAINNET.aavePool,
    weth: MAINNET.weth,
  });
  const { contracts, journal, config } = deployed;

  // Sizes and gas: the deployment checked each; check the whole journal once more.
  for (const entry of journal) {
    assert.ok(entry.runtimeBytes <= MAX_RUNTIME_BYTES, entry.name);
    if (entry.gas !== null)
      assert.ok(BigInt(entry.gas) < MAX_TRANSACTION_GAS, entry.name);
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
  assert.equal(await pool.POOL_MANAGER(), deployer);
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

  // Positions: every listing registered, WETH idle only, ETH in WETH's modes.
  const expected = listings.flatMap((listing) =>
    listing.modes.map((mode) => sealPositionId(listing.address, mode)),
  );
  assert.deepEqual(
    config.positions.map((position) => position.id),
    expected,
  );
  for (const id of expected) assert.equal(await pool.registered(id), true);
  assert.equal(
    await pool.registered(sealPositionId(MAINNET.weth, "aave")),
    false,
  );
  const ethModes = listings[0].modes;
  assert.equal(listings[0].address, ZeroAddress);

  // ETH deposits into each of its positions, then commitRoot.
  const signer = await rpc.getSigner(0);
  const writer = pool.connect(signer) as Contract;
  // A canonical precommitment: eight 32-bit limbs below the KoalaBear modulus (SPEC §1.4).
  const pre =
    "0x" +
    [1, 2, 3, 4, 5, 6, 7, 8]
      .map((limb) => limb.toString(16).padStart(8, "0"))
      .join("");
  const deposits: Record<string, string> = {};
  for (const mode of ethModes) {
    const amount = parseEther("1");
    const receipt = await (
      await writer.deposit(
        ZeroAddress,
        amount,
        pre,
        mode === "idle" ? 0 : 1,
        `0x${"00".repeat(32)}`,
        {
          value: amount,
        },
      )
    ).wait();
    assert.equal(receipt.status, 1);
    const id = sealPositionId(ZeroAddress, mode);
    assert.ok((await pool.totalShares(id)) > 0n, `ETH ${mode} shares`);
    deposits[`ETH ${mode}`] = receipt.gasUsed.toString();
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
  const registrationGas = deployed.registrations.reduce(
    (sum, r) => sum + BigInt(r.gas),
    0n,
  );
  console.log(
    `  registerPosition x${deployed.registrations.length}: ${registrationGas.toLocaleString()} gas`,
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
        registrations: deployed.registrations,
        deposits,
        sealPool: config,
      },
      null,
      2,
    ) + "\n",
  );
  console.log(
    `\nSealPool stack on the fork: ${journal.length} contracts, ${config.positions.length} positions. Journal: ${join(directory, "deployment.json")}`,
  );
} finally {
  rpc.destroy();
  await anvil.stop();
}
