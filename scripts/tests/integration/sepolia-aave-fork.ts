/**
 * `just test-sepolia-fork`: the Sepolia release on a local Anvil fork of Sepolia, deployed by
 * `scripts/deploy/sepolia.ts --rehearse` itself, then the SDK's `PositionWallet` on it with real
 * proofs from the pinned Node prover. Before using the wallet, repeat the deployment with the
 * same journal, then roll back its local blocks and recover both journals on a new branch:
 *  1. Alice deposits every launch reserve into the mock Aave market.
 *  2. Each reserve reports its supply rate as the wallet reads it (`yield-rates.ts`), and
 *     the corresponding Sepolia oracle prices it (`onchain-prices.ts`).
 *  3. After 30 days all positions are worth their deposit plus the rate's interest.
 *  4. Alice withdraws each, interest included, to fresh addresses.
 *  5. She sweeps the USDC into an idle note, then recovers a pool ETH payment to that address.
 * The run directory (`.local/sepolia-fork/run`) holds the connection files the deploy wrote,
 * which the relayer's `make run-testnet` reads with `SEAL_TESTNET_RUN`. `--keep` leaves Anvil running.
 *
 * Upstream RPC: `SEAL_SEPOLIA_RPC_URL`, else `ETHEREUM_SEPOLIA_RPC`, else the wallet's public RPC.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import {
  Contract,
  Interface,
  JsonRpcProvider,
  Wallet,
  ZeroAddress,
  dataSlice,
  formatEther,
  formatUnits,
  parseEther,
  parseUnits,
  toQuantity,
} from "ethers";
import {
  DEPOSIT_ADDRESS_ABI,
  PositionWallet,
  deriveDepositAddress,
  encodeDepositRescue,
  encodeDepositSweep,
  memoryMemoStore,
  nodeProve,
  positionId,
  signDepositRescue,
  wordKeys,
  type StarkHelpers,
} from "@seal-pool/sdk/stark";
import {
  connect,
  detectTarget,
  redactUrl,
  resolveAnvil,
  retry,
  startAnvil,
} from "../../lib/deploy-chain.ts";
import { freePort } from "../../lib/local-postgres.ts";
import { devKey } from "../../lib/position-fork.ts";
import publicNetwork from "../../../config/sepolia/testnet-config.json" with { type: "json" };

const { values } = parseArgs({
  options: {
    keep: { type: "boolean", default: false },
    block: { type: "string" },
  },
});
const root = process.cwd();
const directory = resolve(root, ".local/sepolia-fork");
const run = join(directory, "run");
const CHAIN_ID = 11155111;
const DAYS = 30;
// seal-core's SDK vector account (crates/seal-core/testdata/sdk-vectors.json): public test words.
const ALICE =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art";
const profile: {
  assets: {
    address: string;
    symbol: string;
    decimals: number;
    aprBps?: number;
    testOracle?: boolean;
    mint: string;
    modes: string[];
  }[];
  mockAave: { faucet: string; priceWeth: string; testOracle: string };
} = JSON.parse(
  await readFile(
    "seal-pool/packages/contracts/deployments/profiles/position-sepolia.json",
    "utf8",
  ),
);
const upstream =
  process.env.SEAL_SEPOLIA_RPC_URL ??
  process.env.ETHEREUM_SEPOLIA_RPC ??
  publicNetwork.rpcUrl;
async function anchor() {
  const height =
    values.block === undefined ? "finalized" : Number(values.block);
  assert.ok(
    height === "finalized" || (Number.isSafeInteger(height) && height > 0),
    "Invalid Sepolia block",
  );
  const source = connect(upstream, CHAIN_ID);
  try {
    assert.equal(
      BigInt(await retry(() => source.send("eth_chainId", []))),
      BigInt(CHAIN_ID),
      "Expected Sepolia upstream",
    );
    const block = await retry(() => source.getBlock(height));
    assert.ok(block?.hash, "Sepolia fork block unavailable");
    if (height !== "finalized") assert.equal(block.number, height);
    return { number: block.number, hash: block.hash };
  } finally {
    source.destroy();
  }
}
const { number: forkBlock, hash: forkHash } = await anchor();
const home = join(directory, "anvil-home");
await mkdir(home, { recursive: true, mode: 0o700 });
// Prague: Anvil has no Amsterdam, and Osaka's per-transaction gas cap is below the pinned
// Amsterdam creation limits. Creation costs less here than on Sepolia. A block every second, as
// on a live chain: the deploy waits for each receipt on new blocks.
const anvil = await startAnvil({
  ...resolveAnvil(),
  forkUrl: upstream,
  forkBlock,
  hardfork: "prague",
  chainId: CHAIN_ID,
  port: await freePort(),
  blockTime: 1,
  extraArgs: ["--silent"],
  env: { PATH: process.env.PATH, HOME: home },
});
const rpc = new JsonRpcProvider(anvil.url, CHAIN_ID, {
  staticNetwork: true,
  cacheTimeout: -1,
});
rpc.pollingInterval = 100;

const RESERVE = new Interface([
  "function getReserveData(address) view returns (uint256[15])",
]);
const ERC20 = [
  "function balanceOf(address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
];
const POOL = [
  "function previewRedeem(uint256 id, uint256 shares) view returns (uint256)",
  "function aavePool() view returns (address)",
];

let keep = false;
try {
  const origin = await detectTarget(rpc, anvil.url);
  assert.ok(origin.kind === "fork");
  assert.equal(origin.chainId, CHAIN_ID);
  assert.equal(origin.forkBlock, forkBlock);
  assert.equal(
    origin.forkBlockHash,
    forkHash,
    "Anvil loaded a different Sepolia block",
  );
  console.log(
    `Anvil ${anvil.version} forked Sepolia block ${forkBlock} (${forkHash}) from ${redactUrl(upstream)}`,
  );
  const [deployer, alice] = [0, 1].map((i) => new Wallet(devKey(i)).address);
  for (const address of [deployer, alice]) {
    await rpc.send("anvil_setCode", [address, "0x"]);
    await rpc.send("anvil_setBalance", [
      address,
      toQuantity(parseEther("1000")),
    ]);
  }

  console.log("\n== deploy: scripts/deploy/sepolia.ts --broadcast --rehearse");
  await rm(run, { recursive: true, force: true });
  const startingBalance = await rpc.getBalance(deployer);
  const deploy = async () => {
    const deployed = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "scripts/deploy/sepolia.ts",
        "--broadcast",
        "--rehearse",
        "--directory",
        run,
      ],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "inherit"],
        env: {
          ...process.env,
          SEAL_SEPOLIA_RPC_URL: anvil.url,
          SEAL_TESTNET_PRIVATE_KEY: devKey(0),
        },
      },
    );
    process.stdout.write(deployed.stdout);
    assert.equal(deployed.status, 0, "The Sepolia deployment failed");
    const { transactions, contracts } = JSON.parse(
      await readFile(join(run, "deployment-receipts.json"), "utf8"),
    );
    const count = transactions.length;
    const spent = startingBalance - (await rpc.getBalance(deployer));
    assert.ok(
      deployed.stdout.includes(
        `Sepolia deployment complete. ${count}/${count} transactions. Spent ${formatEther(spent)} of`,
      ),
      "The reported spend must match the deployer's balance change, including wrapped ETH",
    );
    assert.ok(deployed.stdout.includes("0.006 wrapped"));
    for (const { name, address } of contracts)
      assert.ok(deployed.stdout.includes(`${name}  ${address}`));
  };
  const snapshot = await rpc.send("evm_snapshot", []);
  const nonce = () => rpc.getTransactionCount(deployer, "pending");
  const start = await nonce();
  const records = () =>
    Promise.all(
      [
        "deployment-receipts.json",
        "testnet-config.json",
        "relayer-pins.json",
      ].map((file) => readFile(join(run, file), "utf8")),
    );
  await deploy();
  const first = await records();
  const receipts = (
    json: string,
  ): { step: string; hash: string; blockHash: string }[] =>
    JSON.parse(json).transactions;
  const steps = receipts(first[0]);
  assert.ok(
    steps.some((tx) => tx.step === "SealPool") &&
      steps.at(-1)?.step === "RfqCalldata",
  );
  const end = start + steps.length;
  assert.equal(await nonce(), end);

  // A healthy restart must reuse all receipts, including the separate RFQ deployment.
  await deploy();
  assert.equal(await nonce(), end, "Restart consumed another deployer nonce");
  assert.deepEqual(
    await records(),
    first,
    "Restart changed public deployment records",
  );

  // Keep the journal, replace all local deployment blocks, and require the same signed
  // transactions. A later timestamp guarantees a different block hash after the rollback.
  assert.equal(await rpc.send("evm_revert", [snapshot]), true);
  assert.equal(await nonce(), start);
  await rpc.send("evm_increaseTime", [120]);
  await deploy();
  const recovered = receipts((await records())[0]);
  assert.equal(await nonce(), end);
  assert.equal(recovered.length, steps.length);
  for (const [i, tx] of recovered.entries()) {
    assert.equal(tx.step, steps[i].step);
    assert.equal(tx.hash, steps[i].hash, tx.step);
    assert.notEqual(tx.blockHash, steps[i].blockHash, tx.step);
    const receipt = await rpc.getTransactionReceipt(tx.hash);
    assert.equal(receipt?.status, 1, tx.step);
    assert.equal(receipt.blockHash, tx.blockHash, tx.step);
  }
  console.log(
    `Resumed without new transactions and recovered ${steps.length} receipts in replacement blocks.`,
  );
  const web = JSON.parse(
    await readFile(join(run, "testnet-config.json"), "utf8"),
  );
  assert.equal(web.rpcUrl, publicNetwork.rpcUrl);
  assert.deepEqual(web.rpcFallbacks, publicNetwork.rpcFallbacks);
  const seal = web.sealPool;
  assert.equal(web.cappedAavePositions, undefined);
  assert.equal(web.aavePool, seal.aavePool);
  const pool = new Contract(seal.pool, POOL, rpc);
  assert.equal(await pool.aavePool(), web.aavePool);

  const pkg = join(root, "releases/prover/seal-wasm/pkg/");
  const prover = await import(pathToFileURL(join(pkg, "seal_wasm.js")).href);
  prover.initSync({ module: readFileSync(join(pkg, "seal_wasm_bg.wasm")) });
  const wallet = new PositionWallet({
    chainId: BigInt(CHAIN_ID),
    pool: seal.pool,
    deploymentBlock: seal.deploymentBlock,
    positions: seal.positions,
    adapters: {
      intent: seal.intentAdapter,
      rfq: seal.rfqAdapter,
      convert: seal.convertAdapter,
      deposit: seal.depositAdapter,
      depositAddressFactory: seal.depositAddressFactory,
    },
    rpc,
    words: ALICE,
    helpers: prover as StarkHelpers,
    prove: nodeProve(prover),
    memos: memoryMemoStore(),
    save: async () => {},
    onProof: (kind, proof) =>
      console.log(`   ${kind} proof: ${(proof.ms / 1000).toFixed(1)} s`),
  });
  const signer = await rpc.getSigner(alice);
  // Verify the bootstrap mints, including idle-only WBTC and the WETH left after backing interest.
  for (const token of profile.assets) {
    const amount = parseUnits(token.mint, token.decimals);
    assert.ok(
      (await new Contract(token.address, ERC20, rpc).balanceOf(deployer)) >=
        amount,
      token.symbol,
    );
  }
  const deposits = profile.assets
    .filter((asset) => asset.modes.includes("aave"))
    .map((token) => {
      assert.ok(token.aprBps);
      const native = token.symbol === "WETH";
      return {
        id: positionId(native ? ZeroAddress : token.address, "aave"),
        symbol: native ? "ETH" : token.symbol,
        token: token.address,
        decimals: token.decimals,
        aprBps: token.aprBps,
        testOracle: token.testOracle,
        native,
        amount: parseUnits(token.mint, token.decimals),
      };
    });

  console.log("\n== 1. deposits into every Aave position");
  for (const d of deposits) {
    if (d.native) continue;
    const token = new Contract(
      d.token,
      ["function transfer(address,uint256) returns(bool)"],
      await rpc.getSigner(deployer),
    );
    await (await token.transfer(alice, d.amount)).wait();
  }
  for (const d of deposits) {
    const out = await wallet.deposit(signer, d.id, d.amount, 1n);
    assert.ok(out.shares > 0n);
    console.log(`   ${d.symbol}: ${out.shares} shares at leaf ${out.index}`);
  }

  console.log("\n== 2. supply rate and price, as the wallet reads them");
  const oracle = new Contract(
    await new Contract(
      await new Contract(
        web.aavePool,
        ["function ADDRESSES_PROVIDER() view returns (address)"],
        rpc,
      ).ADDRESSES_PROVIDER(),
      ["function getPriceOracle() view returns (address)"],
      rpc,
    ).getPriceOracle(),
    ["function getAssetPrice(address) view returns (uint256)"],
    rpc,
  );
  const aprs = new Map<string, number>();
  for (const d of deposits) {
    const asset = d.token;
    const data = await rpc.call({
      to: web.aavePool,
      data: RESERVE.encodeFunctionData("getReserveData", [asset]),
    });
    const apr = Number(BigInt(dataSlice(data, 64, 96))) / 1e27;
    const expected = d.aprBps / 10_000;
    assert.equal(apr, expected, `${d.symbol} supply rate`);
    const prices = d.testOracle
      ? new Contract(profile.mockAave.testOracle, oracle.interface, rpc)
      : oracle;
    const price =
      Number(
        await prices.getAssetPrice(
          d.native ? profile.mockAave.priceWeth : asset,
        ),
      ) / 1e8;
    assert.ok(price > 0, `${d.symbol} has a price`);
    aprs.set(d.id, apr);
    console.log(
      `   ${d.symbol}: APR ${(apr * 100).toFixed(2)}%, $${price.toLocaleString("en-US")}`,
    );
  }

  console.log(`\n== 3. ${DAYS} days later`);
  const held = new Map<string, bigint>();
  for (const { position, shares } of await wallet.balances())
    if (shares > 0n) held.set(position.id, shares);
  const worth = async (id: string) =>
    (await pool.previewRedeem(id, held.get(id)!)) as bigint;
  const before = new Map<string, bigint>();
  for (const d of deposits) before.set(d.id, await worth(d.id));
  await rpc.send("evm_increaseTime", [DAYS * 86_400]);
  await rpc.send("evm_mine", []);
  const after = new Map<string, bigint>();
  for (const d of deposits) {
    const value = await worth(d.id);
    after.set(d.id, value);
    const gained = value - before.get(d.id)!;
    const expected =
      (Number(d.amount) * aprs.get(d.id)! * DAYS) / 365 / 10 ** d.decimals;
    const got = Number(gained) / 10 ** d.decimals;
    console.log(
      `   ${d.symbol}: ${formatUnits(before.get(d.id)!, d.decimals)} → ${formatUnits(value, d.decimals)} (+${got}, rate predicts +${expected.toFixed(d.decimals)})`,
    );
    assert.ok(
      Math.abs(got - expected) <= expected * 0.001,
      `${d.symbol} interest`,
    );
  }

  console.log("\n== 4. withdrawals with interest");
  const usdc = deposits.find((d) => d.symbol === "USDC")!;
  const keys = wordKeys(ALICE);
  const factory = seal.depositAddressFactory;
  const idleUSDC = positionId(usdc.token, "idle");
  const account = deriveDepositAddress({
    helpers: prover,
    words: ALICE,
    depositKey: keys.depositAddressKey,
    recoveryKey: keys.recoveryKey,
    chainId: BigInt(CHAIN_ID),
    pool: seal.pool,
    factory,
    position: idleUSDC,
    index: 0,
    fees: { maxFee: 1_000_000n, maxFeeBps: 50 },
  });
  for (const d of deposits) {
    const to = d === usdc ? account.address : Wallet.createRandom().address;
    await wallet.withdraw(signer, d.id, held.get(d.id)!, to, d.amount + 1n);
    const received = d.native
      ? await rpc.getBalance(to)
      : ((await new Contract(d.token, ERC20, rpc).balanceOf(to)) as bigint);
    assert.ok(received >= after.get(d.id)!, `${d.symbol} paid in full`);
    console.log(
      `   ${d.symbol}: ${formatUnits(received, d.decimals)} received for ${formatUnits(d.amount, d.decimals)} deposited`,
    );
  }
  console.log(
    "\n== 5. ETH withdrawal to a deployed USDC address and signed rescue",
  );
  const token = new Contract(usdc.token, ERC20, rpc);
  const sweptAssets = await token.balanceOf(account.address);
  const submitter = await rpc.getSigner(deployer);
  const submit = async (data: string) => {
    const receipt = await (
      await submitter.sendTransaction({ to: factory, data })
    ).wait();
    assert.ok(receipt && receipt.status === 1);
    return receipt;
  };
  await submit(encodeDepositSweep(account.terms, 0n));
  assert.equal(await token.balanceOf(account.address), 0n);
  const proxy = new Contract(account.address, DEPOSIT_ADDRESS_ABI, rpc);
  assert.equal(await proxy.rescueNonce(), 0n);
  const eth = positionId(ZeroAddress, "idle");
  const amount = parseEther("0.01");
  const { shares } = await wallet.deposit(signer, eth, amount, amount);
  await wallet.withdraw(signer, eth, shares, account.address, amount);
  assert.equal(await rpc.getBalance(account.address), amount);
  const request = {
    token: ZeroAddress,
    to: Wallet.createRandom().address,
    fee: amount / 100n,
    nonce: 0n,
    deadline: BigInt((await rpc.getBlock("latest"))!.timestamp) + 600n,
  };
  const signature = signDepositRescue(
    account.rescuer.privateKey,
    BigInt(CHAIN_ID),
    account.address,
    request,
  );
  const balance = await rpc.getBalance(deployer);
  const rescue = await submit(
    encodeDepositRescue(account.terms, request, signature),
  );
  assert.equal(
    (await rpc.getBalance(deployer)) + rescue.fee,
    balance + request.fee,
  );
  assert.equal(await rpc.getBalance(request.to), amount - request.fee);
  assert.equal(await rpc.getBalance(account.address), 0n);
  assert.equal(await proxy.rescueNonce(), 1n);
  const swept = (await wallet.balances()).find(
    (b) => b.position.id === idleUSDC,
  );
  assert.equal(swept?.shares, sweptAssets);
  console.log("   Recipient paid, nonce consumed and USDC note recovered.");

  console.log(`\nRun files: ${run}`);
  if (values.keep) {
    keep = true;
    console.log(`Anvil stays at ${anvil.url}. Stop it with Ctrl-C.`);
    await new Promise(() => {});
  }
} finally {
  rpc.destroy();
  if (!keep) await anvil.stop();
}
