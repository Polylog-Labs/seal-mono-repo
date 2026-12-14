/**
 * `just test-sepolia-fork`: the Sepolia release on a local Anvil fork of Sepolia, deployed by
 * `scripts/deploy/sepolia.ts --rehearse` itself, then the SDK's `PositionWallet` on it with real
 * proofs from the pinned Node prover:
 *  1. Alice deposits USDC and DAI into their Aave positions on the mock Aave market.
 *  2. Each reserve reports its supply rate as the wallet reads it (`yield-rates.ts`), and
 *     Aave's Sepolia oracle prices it (`onchain-prices.ts`).
 *  3. After 30 days both positions are worth their deposit plus the rate's interest.
 *  4. Alice withdraws both, interest included, to fresh addresses.
 * The run directory (`.local/sepolia-fork/run`) holds the connection files the deploy wrote,
 * which the relayer's `make run` reads with `SEAL_TESTNET_RUN`. `--keep` leaves Anvil running.
 *
 * Upstream RPC: `SEAL_SEPOLIA_RPC_URL`, else `ETHEREUM_SEPOLIA_RPC`, else the profile's public RPC.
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
  dataSlice,
  formatUnits,
  parseEther,
  parseUnits,
  toQuantity,
} from "ethers";
import {
  PositionWallet,
  memoryMemoStore,
  nodeProve,
  positionId,
  type StarkHelpers,
} from "@seal-pool/sdk/stark";
import { redactUrl, resolveAnvil, startAnvil } from "../../lib/deploy-chain.ts";
import { freePort } from "../../lib/local-postgres.ts";
import { devKey } from "../../lib/position-fork.ts";

const { values } = parseArgs({
  options: { keep: { type: "boolean", default: false } },
});
const root = process.cwd();
const directory = resolve(root, ".local/sepolia-fork");
const run = join(directory, "run");
const CHAIN_ID = 11155111;
const DAYS = 30;
// seal-core's SDK vector account (crates/seal-core/testdata/sdk-vectors.json): public test words.
const ALICE =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art";
const profile = JSON.parse(
  await readFile(
    "seal-pool/packages/contracts/deployments/profiles/position-sepolia.json",
    "utf8",
  ),
);
const upstream =
  process.env.SEAL_SEPOLIA_RPC_URL ??
  process.env.ETHEREUM_SEPOLIA_RPC ??
  profile.rpcUrl;
const source = new JsonRpcProvider(upstream, CHAIN_ID, {
  staticNetwork: true,
  batchMaxCount: 1,
});
const forkBlock = (await source.getBlockNumber()) - 2;
source.destroy();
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

try {
  console.log(
    `Anvil ${anvil.version} forked Sepolia block ${forkBlock} from ${redactUrl(upstream)}`,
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
      stdio: "inherit",
      env: {
        ...process.env,
        SEAL_SEPOLIA_RPC_URL: anvil.url,
        SEAL_TESTNET_PRIVATE_KEY: devKey(0),
      },
    },
  );
  assert.equal(deployed.status, 0, "The Sepolia deployment failed");
  const web = JSON.parse(
    await readFile(join(run, "testnet-config.json"), "utf8"),
  );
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
  // Only faucet-mintable tokens are listed on Sepolia: ETH is idle only, and no WETH.
  const tokenOf = (symbol: string) =>
    profile.assets.find((a) => a.symbol === symbol);
  const deposits = [
    { symbol: "USDC", amount: parseUnits("1000", 6) },
    { symbol: "DAI", amount: parseUnits("1000", 18) },
  ].map(({ symbol, amount }) => {
    const token = tokenOf(symbol);
    return {
      id: positionId(token.address, "aave"),
      symbol,
      token: token.address as string,
      decimals: token.decimals as number,
      amount,
    };
  });

  console.log("\n== 1. deposits into Aave: 1,000 USDC and 1,000 DAI");
  // Aave's Sepolia faucet mints to anyone.
  const faucet = new Contract(
    profile.mockAave.faucet,
    ["function mint(address,address,uint256) returns (uint256)"],
    signer,
  );
  for (const d of deposits)
    await (await faucet.mint(d.token, alice, d.amount)).wait();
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
    const expected =
      profile.assets.find((a) => a.address === asset).aprBps / 10_000;
    assert.equal(apr, expected, `${d.symbol} supply rate`);
    const price = Number(await oracle.getAssetPrice(asset)) / 1e8;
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
  for (const d of deposits) {
    const to = Wallet.createRandom().address;
    await wallet.withdraw(signer, d.id, held.get(d.id)!, to, d.amount + 1n);
    const received = (await new Contract(d.token, ERC20, rpc).balanceOf(
      to,
    )) as bigint;
    assert.ok(received >= after.get(d.id)!, `${d.symbol} paid in full`);
    console.log(
      `   ${d.symbol}: ${formatUnits(received, d.decimals)} received for ${formatUnits(d.amount, d.decimals)} deposited`,
    );
  }
  console.log(`\nRun files: ${run}`);
  if (values.keep) {
    console.log(`Anvil stays at ${anvil.url}. Stop it with Ctrl-C.`);
    await new Promise(() => {});
  }
} finally {
  rpc.destroy();
  if (!values.keep) await anvil.stop();
}
