import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type TransactionRequest,
  Interface,
  getAddress,
  keccak256,
} from "ethers";
import ethereum from "../../../seal-pool/packages/contracts/deployments/profiles/ethereum.json" with { type: "json" };
import {
  ethereumLaunchPositions,
  ethereumWeth,
} from "../../lib/ethereum-listings.ts";
import { verifyMainnetDeployment } from "../../build/mainnet-deployment.ts";
import { readEthereumCreations } from "../../lib/ethereum-creations.ts";

// Use real constructor/child relationships and named addresses from the recorded Sepolia
// rehearsal. The provider and runtime bytes here are synthetic and report chain ID 1.
const configDir = new URL("../../../config/sepolia/", import.meta.url);
const fromFixture = async (file: string) =>
  JSON.parse(await readFile(new URL(file, configDir), "utf8"));
const source = await fromFixture("deployment-receipts.json");
const layout = (await fromFixture("testnet-config.json")).sealPool;
const transactions = source.transactions.filter(
  (tx: { step: string }) => !/^(Sepolia|Register |Aave reserve)/.test(tx.step),
);
const blocks = new Map(transactions.map((tx: any) => [tx.hash, tx]));
const codes = new Map<string, string>();
const contracts = source.contracts
  .filter((row: any) => blocks.has(row.hash) && row.name !== "RfqCalldata")
  .map((row: any, index: number) => {
    const code = "0x60" + index.toString(16).padStart(2, "0");
    codes.set(getAddress(row.address), code);
    return { ...row, codeHash: keccak256(code) };
  });
const codeHashes = Object.fromEntries(
  contracts.map((contract: any) => [contract.address, contract.codeHash]),
);
const blockHash = transactions[0].blockHash;
const record = { version: 1, chainId: 1, pool: layout.pool, codeHashes };
const positions = ethereumLaunchPositions();
const release = {
  chainId: 1,
  poolManager: ethereum.authorities.poolManager,
  positions: positions.length,
  launchPositions: positions,
  intentFillFeeBps: 0,
};
const wallet = {
  ...record,
  local: false,
  rpcUrl: "https://rpc.example",
  rpcPolicy: { checkpoint: { number: transactions[0].block, hash: blockHash } },
  aavePool: ethereum.aavePool,
  sealPool: {
    ...layout,
    ...record,
    positions,
    poolManager: release.poolManager,
    aavePool: ethereum.aavePool,
    weth: ethereumWeth,
  },
};
let directory: string;
before(async () => {
  directory = await mkdtemp(join(tmpdir(), "seal-wallet-release-"));
  for (const [name, value] of Object.entries({
    "mainnet-config": wallet,
    "relayer-pins": record,
    "deployment-receipts": { ...record, transactions, contracts, release },
  }))
    await writeFile(join(directory, name + ".json"), JSON.stringify(value));
});
after(async () => rm(directory, { recursive: true, force: true }));
const byName = Object.fromEntries(
  contracts.map((entry: any) => [entry.name, getAddress(entry.address)]),
);
const dependencies: Record<string, Record<string, string>> = {
  [byName.SealPool]: {
    hasher: byName.Poseidon1KB16,
    verifier: byName.TransactVerifierP100T,
    consolidateVerifier: byName.ConsolidateVerifierP100T,
    rootVerifier: byName.BatchSettlement,
  },
  [byName.TransactVerifierP100T]: {
    DATA: byName.TransactP100TData,
    OOD: byName.TransactConstraintsP100T,
  },
  [byName.ConsolidateVerifierP100T]: {
    DATA: byName.ConsolidateP100TData,
    OOD: byName.ConsolidateConstraintsP100T,
  },
  [byName.BatchSettlement]: {
    aggregateVerifier: byName.RootVerifierTransact16P100,
  },
  [byName.RootVerifierTransact16P100]: {
    DATA0: byName.RootTransact16P100Data0,
    DATA1: byName.RootTransact16P100Data1,
    DATA2: byName.RootTransact16P100Data2,
  },
};
const state = new Interface([
  ...Array.from(
    new Set(Object.values(dependencies).flatMap(Object.keys)),
    (getter) => `function ${getter}() view returns (address)`,
  ),
  "function POOL_MANAGER() view returns(address)",
  "function aavePool() view returns(address)",
  "function weth() view returns(address)",
  "function registered(uint256) view returns(bool)",
  "function feeBps() view returns(uint16)",
]);
const height = transactions[0].block + 100;
const rpc = {
  provider: null,
  async call(tx: TransactionRequest) {
    assert.equal(tx.blockTag, height);
    const read = state.parseTransaction({ data: String(tx.data) })!;
    const target = getAddress(String(tx.to));
    const dependency = dependencies[target]?.[read.name];
    if (dependency)
      return state.encodeFunctionResult(read.fragment, [dependency]);
    assert.equal(
      target,
      getAddress(read.name === "feeBps" ? layout.intentAdapter : layout.pool),
    );
    const values: Record<string, unknown> = {
      POOL_MANAGER: release.poolManager,
      aavePool: ethereum.aavePool,
      weth: ethereumWeth,
      registered:
        read.name === "registered" &&
        positions.some((p) => BigInt(p.id) === read.args[0]),
      feeBps: 0,
    };
    return state.encodeFunctionResult(read.fragment, [values[read.name]]);
  },
  send: async () => "0x1",
  getBlock: async (tag: number | "latest") => ({
    number: tag === "latest" ? height : tag,
    hash: blockHash,
  }),
  getCode: async (address: string, at: number) => {
    assert.equal(at, height);
    return codes.get(getAddress(address)) ?? "0x";
  },
  getTransactionReceipt: async (hash: string) => {
    const tx = blocks.get(hash) as
      | { blockHash: string; block: number; address: string }
      | undefined;
    return tx
      ? {
          status: 1,
          blockHash: tx.blockHash,
          blockNumber: tx.block,
          contractAddress: tx.address,
        }
      : null;
  },
  destroy() {},
};
test("joins the deployment record to successful creation receipts and latest Ethereum code", async () => {
  await verifyMainnetDeployment(directory, () => rpc);
  await assert.rejects(
    verifyMainnetDeployment(directory, () => ({
      ...rpc,
      send: async () => "0xaa36a7",
    })),
    /wrong chain/,
  );
  await assert.rejects(
    verifyMainnetDeployment(directory, () => ({
      ...rpc,
      getCode: async () => "0x01",
    })),
    /runtime mismatch/,
  );
  await assert.rejects(
    verifyMainnetDeployment(directory, () => ({
      ...rpc,
      getTransactionReceipt: async () => null,
    })),
    /transaction receipt mismatch/,
  );
  await assert.rejects(
    verifyMainnetDeployment(directory, () => ({
      ...rpc,
      getBlock: async (tag) =>
        tag === transactions[0].block ? null : rpc.getBlock(tag),
    })),
    /checkpoint mismatch/,
  );
});

test("substituting a different pinned verifier is rejected before contacting Ethereum", async () => {
  const copy = await mkdtemp(join(tmpdir(), "seal-wrong-role-"));
  try {
    for (const file of ["relayer-pins.json", "deployment-receipts.json"])
      await writeFile(join(copy, file), await readFile(join(directory, file)));
    await writeFile(
      join(copy, "mainnet-config.json"),
      JSON.stringify({
        ...wallet,
        sealPool: {
          ...wallet.sealPool,
          transactVerifier: layout.consolidateVerifier,
        },
      }),
    );
    await assert.rejects(
      verifyMainnetDeployment(copy, () => {
        throw new Error("unexpected RPC call");
      }),
      /Wrong deployed contract for transactVerifier/,
    );
  } finally {
    await rm(copy, { recursive: true, force: true });
  }
});

test("rejects inconsistent position metadata even when the wallet and release record agree", async () => {
  const copy = await mkdtemp(join(tmpdir(), "seal-wrong-positions-"));
  try {
    const changed = positions.map((p) =>
      p.symbol === "USDC" ? { ...p, decimals: 18 } : p,
    );
    await writeFile(join(copy, "relayer-pins.json"), JSON.stringify(record));
    await writeFile(
      join(copy, "mainnet-config.json"),
      JSON.stringify({
        ...wallet,
        sealPool: { ...wallet.sealPool, positions: changed },
      }),
    );
    await writeFile(
      join(copy, "deployment-receipts.json"),
      JSON.stringify({
        ...record,
        transactions,
        contracts,
        release: { ...release, launchPositions: changed },
      }),
    );
    await assert.rejects(
      verifyMainnetDeployment(copy, () => {
        throw Error("unexpected RPC call");
      }),
      /position mismatch for USDC aave/,
    );
  } finally {
    await rm(copy, { recursive: true, force: true });
  }
});

test("rejects a missing pool registration, a changed fill fee and a replaced verification block", async () => {
  const usdc = positions.find((p) => p.symbol === "USDC")!;
  const changed = (method: string, data: string, result: unknown) => ({
    ...rpc,
    call: (tx: TransactionRequest) =>
      tx.data === data
        ? Promise.resolve(state.encodeFunctionResult(method, [result]))
        : rpc.call(tx),
  });
  await assert.rejects(
    verifyMainnetDeployment(directory, () =>
      changed(
        "registered",
        state.encodeFunctionData("registered", [usdc.id]),
        false,
      ),
    ),
    /Unregistered Ethereum position: USDC aave/,
  );
  await assert.rejects(
    verifyMainnetDeployment(directory, () =>
      changed("feeBps", state.encodeFunctionData("feeBps"), 1n),
    ),
    /Deployed intent fill fee mismatch/,
  );
  await assert.rejects(
    verifyMainnetDeployment(directory, () => ({
      ...rpc,
      getBlock: async (tag) =>
        tag === height
          ? { number: height, hash: "0x" + "ff".repeat(32) }
          : rpc.getBlock(tag),
    })),
    /verification block changed/,
  );
});

test("every verifier dependency must match its named creation even when all pinned runtimes exist", async () => {
  for (const [source, getters] of Object.entries(dependencies)) {
    for (const getter of Object.keys(getters)) {
      await assert.rejects(
        verifyMainnetDeployment(directory, () => ({
          ...rpc,
          call: async (tx: TransactionRequest) =>
            getAddress(String(tx.to)) === source &&
            tx.data === state.encodeFunctionData(getter)
              ? state.encodeFunctionResult(getter, [layout.pool])
              : rpc.call(tx),
        })),
        new RegExp(
          "Verifier wiring mismatch: .*\\." + getter + " must point to",
        ),
      );
    }
  }
});

test("the Ethereum profile pins every named creation from the deployment rehearsal", async () => {
  const evidence = JSON.parse(
    await readFile(
      new URL(
        "../../../docs/operations/evidence/ethereum-deploy-resume-fork.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  assert.deepEqual(
    Object.keys(ethereum.deployment.creationCodeHashes).sort(),
    evidence.creationReceipts.map((tx: { step: string }) => tx.step).sort(),
  );
});

test("a valid Forge artifact for the first creation with different bytes fails preflight", async () => {
  const root = await mkdtemp(join(tmpdir(), "seal-partial-build-"));
  try {
    const dir = join(
      root,
      "seal-pool/packages/contracts/out/Poseidon1KB16.sol",
    );
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "Poseidon1KB16.json"),
      JSON.stringify({
        ast: { absolutePath: "src/contracts/seal/Poseidon1KB16.sol" },
        bytecode: { object: "0x6000" },
      }),
    );
    await assert.rejects(
      readEthereumCreations(root),
      /creation bytecode mismatch for Poseidon1KB16/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
