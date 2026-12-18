import assert from "node:assert/strict";
import {
  Contract,
  ContractFactory,
  JsonRpcProvider,
  type Signer,
  type TransactionReceipt,
  type TransactionRequest,
  ZeroAddress,
  getAddress,
  getCreateAddress,
  keccak256,
  toBeHex,
} from "ethers";
import { assertLocalRpc } from "./local-funding.ts";
import { readAtOrAfter, safeProblems } from "./deploy-chain.ts";
import ethereum from "../../seal-pool/packages/contracts/deployments/profiles/ethereum.json" with { type: "json" };
import { readSealCreation, type SealArtifact } from "./seal-artifacts.ts";

/** EIP-170: the largest runtime a contract may have. */
export const MAX_RUNTIME_BYTES = 24_576;
/** EIP-3860: the largest initcode a creation may carry. */
export const MAX_INITCODE_BYTES = 49_152;
/** EIP-7825 (Osaka): the most gas one transaction may use. */
export const MAX_TRANSACTION_GAS = 1n << 24n;

export type SealMode = "idle" | "aave";
export type SealListing = {
  symbol: string;
  /** The token, or the zero address for ETH. */
  address: string;
  decimals: number;
  modes: readonly SealMode[];
};
export type SealPosition = {
  /** `uint160(token) | mode << 160`, as 32 bytes of hex. */
  id: string;
  token: string;
  symbol: string;
  decimals: number;
  mode: SealMode;
};
export type SealJournalEntry = {
  name: string;
  address: string;
  /** The creating transaction; a stage and the deposit-address implementation share their deployer's. */
  hash: string;
  /** Gas of the creating transaction, or null for a contract created inside another's. */
  gas: string | null;
  block: number;
  /** The contract whose constructor created this one. */
  createdBy?: string;
  runtimeBytes: number;
  initcodeBytes?: number;
  codeHash: string;
};

const MODE: Record<SealMode, number> = { idle: 0, aave: 1 };
export const sealPositionId = (token: string, mode: SealMode) =>
  toBeHex(BigInt(token) | (BigInt(MODE[mode]) << 160n), 32);

/**
 * The positions to list for `assets` (`registerPosition`; mode 0 idle, 1 Aave), with ETH first as
 * the zero address in WETH's modes. WETH itself has no Aave position: ETH's Aave position supplies
 * WETH and holds the pool's aWETH, which a WETH one would share (`SealPool.positionId`).
 */
export function sealListings(
  assets: readonly SealListing[],
  weth: string,
): SealListing[] {
  const wethAsset = assets.find(
    (asset) => asset.address.toLowerCase() === weth.toLowerCase(),
  );
  return [
    {
      symbol: "ETH",
      address: ZeroAddress,
      decimals: 18,
      modes: wethAsset?.modes ?? ["idle"],
    },
    ...assets.map((asset) => ({
      ...asset,
      modes:
        asset === wethAsset
          ? asset.modes.filter((mode) => mode !== "aave")
          : asset.modes,
    })),
  ];
}

export function sealPositions(
  listings: readonly SealListing[],
): SealPosition[] {
  return listings.flatMap(({ symbol, address, decimals, modes }) =>
    modes.map((mode) => ({
      id: sealPositionId(address, mode),
      token: address,
      symbol,
      decimals,
      mode,
    })),
  );
}

type DeploymentOptions = {
  creationArtifacts?: ReadonlyMap<string, SealArtifact>;
  poolManager: string;
  aavePool?: string;
  weth?: string;
};

type Submit = (
  name: string,
  kind: "deploy" | "call",
  transaction: TransactionRequest,
) => Promise<TransactionReceipt>;

/** Verify the release profile's immutable manager before deployment or listing. */
export async function verifyEthereumPoolManager(
  rpc: JsonRpcProvider,
  manager: string,
  block: number,
) {
  assert.equal(
    getAddress(manager),
    getAddress(ethereum.authorities.poolManager),
    "Pool manager differs from the Ethereum profile",
  );
  const problems = await safeProblems(
    rpc,
    manager,
    ethereum.deployment.safe,
    block,
  );
  assert.deepEqual(
    problems,
    [],
    "Pool manager Safe failed verification: " + problems.join(", "),
  );
}

/** Deploy and activate test positions on a disposable Anvil chain. */
export async function deployLocalSealPool(
  rpc: JsonRpcProvider,
  root: string,
  options: Omit<DeploymentOptions, "poolManager"> & {
    listings: readonly SealListing[];
  },
) {
  assertLocalRpc(rpc._getConnection().url);
  assert.match(await rpc.send("web3_clientVersion", []), /anvil/i);
  const signer = await rpc.getSigner(0);
  const submit: Submit = async (name, _, tx) => {
    const receipt = await (await signer.sendTransaction(tx)).wait();
    assert.equal(receipt?.status, 1, `${name} failed`);
    assert.ok(
      receipt!.gasUsed < MAX_TRANSACTION_GAS,
      `${name} exceeds the Anvil gas cap`,
    );
    return receipt!;
  };
  const { listings, ...contracts } = options;
  const deployed = await deploySealPool(
    rpc,
    signer,
    root,
    {
      ...contracts,
      poolManager: await signer.getAddress(),
    },
    submit,
  );
  deployed.config.positions = await registerTestPositions(
    deployed.pool,
    listings,
    submit,
  );
  return deployed;
}

/** Share the constructor order, ABI encoding, and receipt checks across deployment targets. */
export async function deploySealPool(
  rpc: JsonRpcProvider,
  signer: Signer,
  root: string,
  options: DeploymentOptions,
  submit: Submit,
) {
  const chainId = Number(BigInt(await rpc.send("eth_chainId", [])));
  const manager = getAddress(options.poolManager);
  assert.notEqual(manager, ZeroAddress, "A nonzero pool manager is required");
  if (chainId === 1)
    await verifyEthereumPoolManager(rpc, manager, await rpc.getBlockNumber());
  let deploymentBlock = 0;
  const journal: SealJournalEntry[] = [];

  async function created(name: string, address: string, createdBy: string) {
    const parent = journal.find((entry) => entry.name === createdBy)!;
    const code = await runtimeCode(address, parent.block, name);
    const runtimeBytes = (code.length - 2) / 2;
    assert.ok(runtimeBytes > 0, `${name} was not created by ${createdBy}`);
    assert.ok(
      runtimeBytes <= MAX_RUNTIME_BYTES,
      `${name} runtime exceeds EIP-170`,
    );
    journal.push({
      name,
      address,
      hash: parent.hash,
      gas: null,
      block: parent.block,
      createdBy,
      runtimeBytes,
      codeHash: keccak256(code),
    });
    return address;
  }

  const runtimeCode = (address: string, block: number, name: string) =>
    readAtOrAfter(
      rpc,
      block,
      () => rpc.getCode(address),
      (code) => code !== "0x",
      name,
    );

  async function deploy(name: string, args: unknown[] = []): Promise<Contract> {
    const artifact = options.creationArtifacts
      ? options.creationArtifacts.get(name)
      : await readSealCreation(root, name);
    assert.ok(artifact, `Missing reviewed creation artifact for ${name}`);
    assert.deepEqual(
      Object.keys(artifact.bytecode.linkReferences ?? {}),
      [],
      `${name} links a library`,
    );
    const factory = new ContractFactory(
      artifact.abi,
      artifact.bytecode.object,
      signer,
    );
    const transaction = await factory.getDeployTransaction(...args);
    const initcodeBytes = (transaction.data!.length - 2) / 2;
    assert.ok(
      initcodeBytes <= MAX_INITCODE_BYTES,
      `${name} initcode exceeds EIP-3860`,
    );
    const receipt = await submit(name, "deploy", transaction);
    assert.equal(receipt.status, 1, `${name} deployment failed`);
    const address = receipt.contractAddress;
    assert.ok(address, `${name} receipt has no contract address`);
    const code = await runtimeCode(address, receipt.blockNumber, name);
    if (name === "SealPool") deploymentBlock = receipt.blockNumber;
    const runtimeBytes = (code.length - 2) / 2;
    assert.ok(
      runtimeBytes <= MAX_RUNTIME_BYTES,
      `${name} runtime exceeds EIP-170`,
    );
    journal.push({
      name,
      address,
      hash: receipt.hash,
      gas: receipt.gasUsed.toString(),
      block: receipt.blockNumber,
      runtimeBytes,
      initcodeBytes,
      codeHash: keccak256(code),
    });
    return factory.attach(address) as Contract;
  }
  const at = (contract: Contract) => contract.getAddress();

  // The hasher, then the verifiers with their data contracts.
  const hasher = await deploy("Poseidon1KB16");
  const transactData = await deploy("TransactP100TData");
  const transactVerifier = await deploy("TransactVerifierP100T", [
    await at(transactData),
  ]);
  // The constructor's one CREATE (nonce 1): the constraint stage.
  const transactStage = await created(
    "TransactConstraintsP100T",
    getCreateAddress({ from: await at(transactVerifier), nonce: 1 }),
    "TransactVerifierP100T",
  );
  const consolidateData = await deploy("ConsolidateP100TData");
  const consolidateVerifier = await deploy("ConsolidateVerifierP100T", [
    await at(consolidateData),
  ]);
  const consolidateStage = await created(
    "ConsolidateConstraintsP100T",
    getCreateAddress({ from: await at(consolidateVerifier), nonce: 1 }),
    "ConsolidateVerifierP100T",
  );
  async function deployRootVerifier(data: string, verifier: string) {
    const addresses: string[] = [];
    for (const part of [0, 1, 2]) {
      const contract = await deploy(`${data}${part}`);
      addresses.push(await at(contract));
    }
    return deploy(verifier, addresses);
  }
  const aggregateVerifier = await deployRootVerifier(
    "RootTransact16P100Data",
    "RootVerifierTransact16P100",
  );
  const rootVerifier = await deploy("BatchSettlement", [
    await at(aggregateVerifier),
  ]);

  const aavePool = options.aavePool ?? ZeroAddress;
  const weth = options.weth ?? ZeroAddress;
  const pool = await deploy("SealPool", [
    await at(transactVerifier),
    await at(hasher),
    aavePool,
    weth,
    await at(rootVerifier),
    await at(consolidateVerifier),
    manager,
  ]);
  const poolAddress = await at(pool);
  const poolManager = await pool.POOL_MANAGER();
  assert.equal(poolManager, manager, "Deployed pool has the wrong manager");
  const intentAdapter = await deploy("IntentAdapter", [poolAddress]);
  const rfqAdapter = await deploy("RfqAdapter", [poolAddress]);
  const depositAdapter = await deploy("DepositAdapter", [poolAddress]);
  const callAdapter = await deploy("CallAdapter", [poolAddress]);
  const convertAdapter = await deploy("ConvertAdapter", [poolAddress]);
  const routeSolver = await deploy("SealRouteSolver", [
    await at(intentAdapter),
  ]);
  const depositAddressFactory = await deploy("SealDepositAddressFactory", [
    poolAddress,
  ]);
  const depositAddressImplementation = await created(
    "SealDepositAddress",
    await depositAddressFactory.implementation(),
    "SealDepositAddressFactory",
  );

  const contracts = {
    pool: poolAddress,
    hasher: await at(hasher),
    transactVerifier: await at(transactVerifier),
    transactStage,
    consolidateVerifier: await at(consolidateVerifier),
    consolidateStage,
    rootVerifier: await at(rootVerifier),
    // The relayer's batch route settles through it (intent-service-rs batchSettlement).
    batchSettlement: await at(rootVerifier),
    aggregateVerifier: await at(aggregateVerifier),
    callAdapter: await at(callAdapter),
    intentAdapter: await at(intentAdapter),
    rfqAdapter: await at(rfqAdapter),
    depositAdapter: await at(depositAdapter),
    convertAdapter: await at(convertAdapter),
    routeSolver: await at(routeSolver),
    depositAddressFactory: await at(depositAddressFactory),
    depositAddressImplementation,
  };
  return {
    pool,
    contracts,
    /** The deployment as the fork configuration's `sealPool` section carries it. */
    config: {
      chainId,
      deploymentBlock,
      // seal-cli's name for it (`--config`).
      fromBlock: deploymentBlock,
      poolManager,
      aavePool,
      weth,
      ...contracts,
      positions: [] as SealPosition[],
      codeHashes: Object.fromEntries(
        journal.map(({ address, codeHash }) => [address, codeHash]),
      ),
    },
    journal,
  };
}

/** Local fixtures and Sepolia register their test positions directly. */
export async function registerTestPositions(
  pool: Contract,
  listings: readonly SealListing[],
  submit: Submit,
) {
  const provider = pool.runner?.provider;
  assert.ok(provider, "A connected pool is required");
  const { chainId } = await provider.getNetwork();
  assert.ok(
    chainId !== 1n && chainId !== 8453n,
    "Use the Safe listing batch on Ethereum and Base",
  );
  const positions = sealPositions(listings);
  for (const { id, token, mode, symbol } of positions) {
    const receipt = await submit(
      `Register ${symbol} ${mode}`,
      "call",
      await pool.registerPosition.populateTransaction(token, MODE[mode]),
    );
    assert.equal(
      receipt.status,
      1,
      `Registration failed for ${symbol} ${mode}`,
    );
    assert.equal(
      await pool.registered(id, { blockTag: receipt.blockNumber }),
      true,
    );
  }
  return positions;
}
