/**
 * Local Ethereum fork. A relayer opens a WETH/USDC position with a real direct
 * STARK, then closes it into a recoverable ETH note using only a signature.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  Contract,
  ContractFactory,
  JsonRpcProvider,
  TypedDataEncoder,
  Wallet,
  ZeroAddress,
  ZeroHash,
  parseEther,
  toQuantity,
} from "ethers";
import {
  PositionWallet,
  ROOT_LABELS,
  createRootPhrase,
  memoryMemoStore,
  nodeProve,
  positionId,
  rootKey,
  rootSeed,
  type StarkHelpers,
} from "@seal-pool/sdk";
import { resolveAnvil, startAnvil } from "../../lib/deploy-chain.ts";
import { freePort } from "../../lib/local-postgres.ts";
import {
  marginController,
  marginSigningData,
  POOL_MARGIN,
  signDisableCollateral,
} from "@seal-pool/sdk/stark";
import {
  FORK_ASSETS,
  FORK_CHAIN_ID,
  MAINNET,
  devKey,
} from "../../lib/position-fork.ts";
import {
  deployLocalSealPool,
  sealListings,
} from "../../lib/seal-deployment.ts";

const root = process.cwd();
const directory = resolve(root, ".local/pool-margin-fork");
const chainId = BigInt(FORK_CHAIN_ID);
const USDC = FORK_ASSETS.find((a) => a.symbol === "USDC")!;
const ETH = positionId(ZeroAddress, "idle");
const contractsDir = "seal-pool/packages/contracts";
const artifact = (name: string) =>
  JSON.parse(
    readFileSync(
      join(contractsDir, "out", name + ".sol", name + ".json"),
      "utf8",
    ),
  );
type Prover = StarkHelpers & Parameters<typeof nodeProve>[0];
const pkg = join(root, "releases/prover/seal-wasm/pkg/");
const prover = (await import(
  pathToFileURL(join(pkg, "seal_wasm.js")).href
)) as Prover & {
  initSync(o: { module: Uint8Array }): unknown;
};
prover.initSync({ module: readFileSync(join(pkg, "seal_wasm_bg.wasm")) });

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
const forkBlock = process.env.STARK_SDK_FORK_BLOCK
  ? Number(process.env.STARK_SDK_FORK_BLOCK)
  : (await source.getBlockNumber()) - 2;
assert.ok(Number.isSafeInteger(forkBlock) && forkBlock > 0);
source.destroy();
await mkdir(join(directory, "anvil-home"), { recursive: true, mode: 0o700 });
const anvil = await startAnvil({
  ...resolveAnvil(),
  forkUrl: upstream,
  forkBlock,
  hardfork: profile.deployment.hardfork,
  chainId: FORK_CHAIN_ID,
  port: await freePort(),
  extraArgs: ["--silent"],
  env: { PATH: process.env.PATH, HOME: join(directory, "anvil-home") },
});
const rpc = new JsonRpcProvider(anvil.url, FORK_CHAIN_ID, {
  staticNetwork: true,
  cacheTimeout: -1,
});
rpc.pollingInterval = 100;
try {
  const keys = [0, 1, 2].map((i) => new Wallet(devKey(i)).address);
  for (const address of keys) {
    await rpc.send("anvil_setCode", [address, "0x"]);
    await rpc.send("anvil_setBalance", [
      address,
      toQuantity(parseEther("1000")),
    ]);
  }
  const deployer = await rpc.getSigner(0);
  const depositor = await rpc.getSigner(1);
  const relayer = await rpc.getSigner(2);
  const { contracts, config, pool } = await deployLocalSealPool(rpc, root, {
    listings: sealListings([{ ...USDC, modes: ["idle"] }], MAINNET.weth),
    aavePool: MAINNET.aavePool,
    weth: MAINNET.weth,
  });
  async function deploy(name: string, ...args: string[]) {
    const { abi, bytecode } = artifact(name);
    const instance = await new ContractFactory(
      abi,
      bytecode.object,
      deployer,
    ).deploy(...args);
    await instance.waitForDeployment();
    return new Contract(await instance.getAddress(), abi, relayer);
  }
  const fees = await deploy("MarginFees", deployer.address, "0");
  const adapter = await deploy(
    "SealPoolMarginAdapter",
    contracts.pool,
    MAINNET.aavePool,
    MAINNET.uniswapFactory,
    await fees.getAddress(),
    MAINNET.wstETH,
  );
  const walletAdapter = await deploy(
    "SealPublicMarginAdapter",
    contracts.pool,
    MAINNET.aavePool,
    MAINNET.uniswapFactory,
    await fees.getAddress(),
    MAINNET.weth,
    MAINNET.wstETH,
  );
  const target = await adapter.getAddress();
  const { domain, types } = marginSigningData(chainId, target);
  const words = createRootPhrase();
  const prove = nodeProve(prover);
  const restore = () =>
    new PositionWallet({
      chainId,
      pool: contracts.pool,
      deploymentBlock: config.deploymentBlock,
      positions: config.positions,
      rpc,
      words,
      helpers: prover,
      prove,
      memos: memoryMemoStore(),
      save: async () => {},
    });
  const controllerFor = (salt: string) => {
    const seed = rootSeed(words);
    const key = rootKey(seed, ROOT_LABELS.margin);
    try {
      return marginController(key, chainId, target, salt);
    } finally {
      seed.fill(0);
      key.fill(0);
    }
  };

  const wallet = restore();
  const margin = parseEther("1");
  const fee = parseEther("0.001");
  await wallet.deposit(depositor, ETH, margin + fee, 1n);
  const view = await wallet.sync();
  const [note] = wallet.notes(view);
  const controller = controllerFor(note.nf);
  assert.notEqual(controller.address, depositor.address);
  const account = new Contract(
    await adapter.accountFor(controller.address, note.nf),
    artifact("SealMarginAccount").abi,
    rpc,
  );
  const address = await account.getAddress();
  const deadline = view.time + 3600;
  const open = {
    operation: 0,
    account: address,
    controller: controller.address,
    collateral: MAINNET.weth,
    debt: USDC.address,
    salt: note.nf,
    poolFee: 500,
    nonce: 0,
    deadline,
    margin,
    flashAmount: parseEther("0.1"),
    maxDebt: 400_000_000n,
    withdrawAmount: 0,
    maxProtocolFee: 0,
    maxSwapInput: 400_000_000n,
    maxFlashFee: parseEther("0.001"),
    sqrtPriceLimitX96: 0,
    outputPrecommitment: 0,
    refundPrecommitment: 0,
    minAssetsOut: 0,
    minSharesOut: 0,
    minRefundShares: 0,
    relayer: relayer.address,
    relayerFee: fee,
    recoveryHash: ZeroHash,
    payoutRecipient: ZeroAddress,
    pendingShield: false,
    minHealthFactor: parseEther("1.5"),
    eModeCategory: 0,
    settlementPosition: ZeroAddress,
  };
  const digest = TypedDataEncoder.hash(domain, types, open);
  assert.equal(await adapter.actionHash(open), digest);
  const signature = await controller.signTypedData(domain, types, open);
  const witness = {
    chainId: FORK_CHAIN_ID,
    pool: contracts.pool,
    words,
    expiry: deadline,
    in: [note.file],
    inIndex: [note.index],
    ...(() => {
      const tree = new prover.PoolTree();
      tree.append(view.leaves);
      const membership = tree.membership(view.leaves.length, [note.index]);
      tree.free();
      return membership;
    })(),
    publicOut: note.shares.toString(),
    relayer: relayer.address,
    fee: fee.toString(),
    hintOp: "withdraw" as const,
  };
  const exitTerms = {
    operation: 4,
    nonce: 1,
    margin: 0n,
    flashAmount: 0n,
    maxFlashFee: 1_000_000n,
    maxSwapInput: parseEther("0.3"),
    minAssetsOut: parseEther("0.9"),
  };
  const gas = { gasLimit: 15_000_000n };
  // Same starting state, note and fee. Revert this branch before using the adapter.
  const snapshot = await rpc.send("evm_snapshot", []);
  const direct = await prove("transact", {
    ...witness,
    recipient: controller.address,
  });
  const receipt = await (
    await relayer.sendTransaction({
      to: contracts.pool,
      data: direct.result.calldata,
      ...gas,
    })
  ).wait();
  assert.equal(await rpc.getBalance(controller.address), margin);
  console.log("Block", forkBlock, "direct withdrawal gas", receipt!.gasUsed);
  // Give the EOA a gas budget off-chain so both branches trade exactly one ETH.
  await rpc.send("anvil_setBalance", [
    controller.address,
    toQuantity(margin + parseEther("1")),
  ]);
  const eoa = controller.connect(rpc);
  const weth = new Contract(
    MAINNET.weth,
    [
      "function deposit() payable",
      "function withdraw(uint256)",
      "function approve(address,uint256)",
      "function balanceOf(address) view returns (uint256)",
    ],
    eoa,
  );
  const publicAdapter = walletAdapter.connect(eoa) as Contract;
  const publicOpen = {
    ...open,
    relayer: ZeroAddress,
    relayerFee: 0n,
    account: await publicAdapter.accountFor(controller.address, note.nf),
  };
  const wrap = await (await weth.deposit({ value: margin })).wait();
  const approve = await (
    await weth.approve(await publicAdapter.getAddress(), margin)
  ).wait();
  const trade = await (
    await publicAdapter.execute(publicOpen, "0x", "0x", gas)
  ).wait();
  const unwind = await (
    await publicAdapter.execute(
      { ...publicOpen, ...exitTerms },
      "0x",
      "0x",
      gas,
    )
  ).wait();
  const proceeds: bigint = await weth.balanceOf(controller.address);
  assert.ok(proceeds >= exitTerms.minAssetsOut);
  const unwrap = await (await weth.withdraw(proceeds)).wait();
  const credit = wallet.prepareDepositNote();
  const deposit = await (
    await (pool.connect(eoa) as Contract).deposit(
      ZeroAddress,
      proceeds,
      credit.precommitment,
      0,
      credit.hint,
      { value: proceeds },
    )
  ).wait();
  const eoaOpen =
    receipt!.gasUsed + wrap.gasUsed + approve.gasUsed + trade.gasUsed;
  const eoaClose = unwind.gasUsed + unwrap.gasUsed + deposit.gasUsed;
  console.log(
    "Fresh EOA through open",
    eoaOpen,
    "close and return",
    eoaClose,
    "total",
    eoaOpen + eoaClose,
  );
  assert.ok(await rpc.send("evm_revert", [snapshot]));
  const { result: spend } = await prove("transact", {
    ...witness,
    recipient: target,
    actionHash: digest,
  });
  assert.equal(spend.method, "transactForAction");
  assert.equal(spend.nf[0], note.nf);
  await assert.rejects(
    adapter.fund.staticCall({ ...open, maxDebt: 1 }, signature, spend),
    /InvalidController/,
  );
  const changed = { ...open, poolFee: 3000 };
  await assert.rejects(
    adapter.fund.staticCall(
      changed,
      await controller.signTypedData(domain, types, changed),
      spend,
    ),
    (error: { data?: string }) =>
      error.data === pool.interface.getError("ContextMismatch")!.selector,
  );
  assert.equal(await pool.nullifierSpent(note.nf), false);
  const opened = await (await adapter.fund(open, signature, spend, gas)).wait();
  console.log("Atomic funded open gas", opened.gasUsed);
  assert.equal(await pool.nullifierSpent(note.nf), true);
  assert.equal(await account.controller(), controller.address);
  assert.equal(await account.nonce(), 1n);
  assert.ok((await account.debtBalance()) > 0n);
  assert.ok((await account.healthFactor()) >= open.minHealthFactor);
  assert.equal(await rpc.getBalance(controller.address), 0n);
  assert.equal(await rpc.getBalance(target), 0n);
  await assert.rejects(
    adapter.fund.staticCall(open, signature, spend),
    /InvalidAccount/,
  );

  const events = await adapter.queryFilter(
    adapter.filters.PositionOpened(),
    config.deploymentBlock,
  );
  assert.equal(events.length, 1);
  const { salt } = adapter.interface.parseLog(events[0])!.args;
  const recovered = controllerFor(salt);
  assert.equal(recovered.address, controller.address);
  // The SDK must sign the adapter's exact request and reach the clone's selected-asset check.
  const disable = await signDisableCollateral(chainId, target, recovered, {
    account: address,
    salt,
    asset: open.collateral,
    deadline,
  });
  assert.equal(
    await adapter.disableCollateralHash(disable.request),
    disable.requestHash,
  );
  await assert.rejects(
    rpc.call({
      to: target,
      from: relayer.address,
      data: POOL_MARGIN.encodeFunctionData("disableCollateral", [
        disable.request,
        disable.signature,
      ]),
    }),
    (error: { data?: string }) =>
      error.data === account.interface.getError("SelectedCollateral")!.selector,
  );
  const output = restore().prepareDepositNote();
  const close = {
    ...open,
    ...exitTerms,
    minSharesOut: exitTerms.minAssetsOut,
    outputPrecommitment: BigInt(output.precommitment),
    recoveryHash: output.hint,
  };
  const closeSig = await recovered.signTypedData(domain, types, close);
  await assert.rejects(
    adapter.settle.staticCall({ ...close, outputPrecommitment: 1n }, closeSig),
    /InvalidController/,
  );
  const costly = { ...close, minSharesOut: parseEther("2") };
  await assert.rejects(
    adapter.settle.staticCall(
      costly,
      await recovered.signTypedData(domain, types, costly),
    ),
    /BelowMinimum/,
  );
  assert.equal(await account.nonce(), 1n);
  const closed = await (await adapter.settle(close, closeSig, gas)).wait();
  console.log(
    "Signature-only close and redeposit gas",
    closed.gasUsed,
    "total",
    opened.gasUsed + closed.gasUsed,
  );
  assert.equal(await account.debtBalance(), 0n);
  assert.equal(await account.nonce(), 2n);
  await assert.rejects(
    adapter.settle.staticCall(close, closeSig),
    /InvalidAccount/,
  );
  const restored = restore();
  const notes = restored.notes(await restored.sync()).filter((n) => !n.spent);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].position, ETH);
  assert.ok(notes[0].shares >= close.minSharesOut);
  assert.equal(await pool.totalShares(0), notes[0].shares);
  assert.equal(await rpc.getBalance(controller.address), 0n);
  console.log("Recovered the account and exit note from the words.");
} finally {
  rpc.destroy();
  await anvil.stop();
}
