import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
import { rehearsalFork, rehearsalPool } from "../../lib/rehearsal-fork.ts";
import { verifyMainnetDeployment } from "../../build/mainnet-deployment.ts";
import {
  ethereumPlanSha256,
  readEthereumCreations,
} from "../../lib/ethereum-creations.ts";
import {
  ethereumForkManifest,
  forkSource,
  verifyServedFork,
} from "../../release/ethereum-fork.ts";
import {
  catalogDeployments,
  main as releaseCommand,
  verifyRelease,
  type SignedRelease,
} from "../../release/manifest.ts";
import { sha256Hex } from "../../lib/deploy-plan.ts";
import { starkProverVersion } from "../../build/stark-prover-version.ts";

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

async function localDeployment() {
  const run = await mkdtemp(join(directory, "fork-"));
  const fork = {
    chainId: 1,
    blockNumber: transactions[0].block - 1,
    blockHash,
  };
  const config = {
    ...wallet,
    local: true,
    rpcUrl: "http://127.0.0.1:18545",
    fork,
  };
  const commit = "a".repeat(40);
  const receipt = {
    ...release,
    commit,
    planSha256: ethereumPlanSha256(commit),
    target: "fork-" + fork.blockHash,
  };
  for (const [name, value] of Object.entries({
    "mainnet-config": config,
    "relayer-pins": record,
    "deployment-receipts": {
      ...record,
      transactions,
      contracts,
      release: receipt,
    },
  }))
    await writeFile(join(run, name + ".json"), JSON.stringify(value));
  const provider = {
    ...rpc,
    async send(method: string) {
      if (method === "web3_clientVersion") return "anvil/v1.5.1";
      if (method === "anvil_nodeInfo")
        return {
          forkConfig: {
            forkBlockNumber: fork.blockNumber,
            forkUrl: "private-upstream",
          },
        };
      assert.equal(method, "eth_chainId");
      return "0x1";
    },
  };
  const source = { commit, sourceTree: "b".repeat(40) };
  return { run, fork, config, source, provider };
}

test("a local chain-ID-1 catalog requires the original fork and cannot select a live release", async () => {
  const { run, fork, config, provider } = await localDeployment();
  await assert.rejects(
    verifyMainnetDeployment(run, () => provider),
    /live or rehearsal/,
  );
  await assert.rejects(catalogDeployments(config), /public release deployment/);
  await assert.rejects(
    verifyMainnetDeployment(
      run,
      () => ({
        ...provider,
        getBlock: async (tag) =>
          tag === fork.blockNumber
            ? { number: tag, hash: "0x" + "91".repeat(32) }
            : rpc.getBlock(tag),
      }),
      true,
    ),
    /Fork anchor mismatch/,
  );
  assert.throws(() => forkSource(() => " M scripts/file.ts"), /clean checkout/);
});

async function forkInventory() {
  const { run, fork, source, provider } = await localDeployment();
  const deployed = await verifyMainnetDeployment(run, () => provider, true);
  const site = join(run, "dist");
  const prefix = join(site, "prover", starkProverVersion());
  await cp(
    new URL("../../../releases/prover/seal-wasm/", import.meta.url),
    prefix,
    { recursive: true },
  );
  await writeFile(join(prefix, "stark-prover.js"), "// bundled worker");
  await writeFile(join(site, "index.html"), "<html></html>");
  const config = join(site, "mainnet-config.json");
  await cp(join(run, "mainnet-config.json"), config);
  const binary = join(run, "seal");
  await writeFile(binary, "test binary");
  const input = "seal:x86_64-unknown-linux-gnu=" + binary;
  const report = await ethereumForkManifest(site, source, deployed, [input]);
  return {
    run,
    fork,
    source,
    deployed,
    site,
    config,
    binary,
    input,
    report,
    provider,
  };
}

test("settlement and SDK replicas require the original catalog and an unchanged parent", async () => {
  const { run, provider, report } = await forkInventory();
  const path = join(run, "fork-manifest.json");
  await writeFile(path, JSON.stringify(report));
  const dump = async (method: string) => {
    if (method === "anvil_dumpState") return "0x0123";
    return provider.send(method);
  };
  const fork = await rehearsalFork(run, () => ({ ...provider, send: dump }));
  assert.equal(fork.manifestSha256, sha256Hex(JSON.stringify(report)));
  assert.equal(fork.block.number, height);
  assert.equal(fork.origin.number, report.deployment.fork!.number);
  let advanced = false;
  await assert.rejects(
    rehearsalFork(run, () => ({
      ...provider,
      send: async (method: string) => {
        if (method === "anvil_dumpState") advanced = true;
        return dump(method);
      },
      getBlock: async (tag) =>
        advanced && tag === "latest"
          ? { number: height + 1, hash: blockHash }
          : provider.getBlock(tag),
    })),
    /advanced during snapshot/,
  );
  await writeFile(
    path,
    JSON.stringify({
      ...report,
      deployment: {
        ...report.deployment,
        verifiedAt: { number: height - 1, hash: blockHash },
      },
    }),
  );
  await assert.rejects(
    rehearsalFork(run, () => provider),
    /original fork/,
  );
  await assert.rejects(
    rehearsalFork(directory, () => provider),
    /loopback/,
  );
});

test("a replica preserves roles and launch listings and cannot load into chain 1", async () => {
  const { run, provider, report } = await forkInventory();
  await writeFile(join(run, "fork-manifest.json"), JSON.stringify(report));
  const fork = await rehearsalFork(run, () => ({
    ...provider,
    send: async (method: string) =>
      method === "anvil_dumpState" ? "0x0123" : provider.send(method),
  }));
  let loaded = 0;
  const child = {
    ...rpc,
    send: async (method: string, args: unknown[]) => {
      if (method === "eth_chainId") return "0x7a69";
      if (method === "web3_clientVersion") return "anvil/v1.5.1";
      assert.equal(method, "anvil_loadState");
      assert.deepEqual(args, ["0x0123"]);
      loaded++;
      return true;
    },
  };
  await assert.rejects(
    rehearsalPool(fork, {
      ...child,
      send: async (method) => {
        assert.equal(method, "eth_chainId");
        return "0x1";
      },
    }),
    /isolated development/,
  );
  await assert.rejects(
    rehearsalPool(fork, { ...child, getBlock: async () => null }),
    /fork origin/,
  );
  for (const refused of [false, true]) {
    await assert.rejects(
      rehearsalPool(fork, {
        ...child,
        send: async (method, args) => {
          if (method !== "anvil_loadState") return child.send(method, args);
          if (refused) throw new Error("restore unsupported");
          return false;
        },
      }),
      refused ? /Could not restore the Anvil state/ : /Snapshot restore failed/,
    );
  }
  assert.equal(loaded, 0);
  const copy = await rehearsalPool(fork, child);
  assert.equal(loaded, 1);
  assert.equal(copy.config.chainId, 31337);
  assert.equal(copy.config.deploymentBlock, fork.config.deploymentBlock);
  assert.equal(copy.contracts.pool, getAddress(layout.pool));
  assert.equal(
    copy.contracts.batchSettlement,
    getAddress(layout.batchSettlement),
  );
  assert.deepEqual(copy.config.positions, positions);
  assert.equal(fork.config.chainId, 1);
  await assert.rejects(
    rehearsalPool(fork, {
      ...child,
      send: async (method, args) =>
        method === "eth_chainId" && loaded > 1
          ? "0x1"
          : child.send(method, args),
    }),
    /Snapshot changed/,
  );
  await assert.rejects(
    rehearsalPool(fork, { ...child, getCode: async () => "0x01" }),
    /runtime mismatch/,
  );
  await assert.rejects(
    rehearsalPool(fork, {
      ...child,
      call: async () => state.encodeFunctionResult("registered", [false]),
    }),
    /position missing/,
  );
});

test("a fork wallet must serve every recorded file even after the head advances", async () => {
  const { site, report, binary, source, deployed, input } =
    await forkInventory();
  const origin = "http://127.0.0.1:4180";
  const file = JSON.stringify(report, null, 2) + "\n";
  const advanced = {
    ...deployed,
    verifiedAt: { number: height + 4, hash: "0x" + "92".repeat(32) },
  };
  const current = await ethereumForkManifest(site, source, advanced, [input]);
  const entry = current.site.files["index.html"];
  const served = new Set<string>();
  const request: typeof fetch = async (url, options) => {
    assert.ok(url instanceof URL);
    assert.equal(url.origin, origin);
    assert.equal(options?.redirect, "error");
    const path = decodeURIComponent(url.pathname.slice(1));
    served.add(path);
    return new Response(new Uint8Array(await readFile(join(site, path))));
  };
  const block = async (number: number) => {
    assert.equal(number, height);
    return { number, hash: blockHash };
  };
  const verify = (
    observed = current,
    body = entry,
    rpc = block,
    wallet = origin,
  ) => verifyServedFork(file, observed, wallet, body, rpc, request);

  assert.deepEqual(await verify(), {
    forkManifestSha256: sha256Hex(file),
    verifiedSiteFiles: report.site.count,
  });
  assert.deepEqual([...served].sort(), Object.keys(report.site.files).sort());
  served.clear();
  await assert.rejects(
    verify(current, entry, block, "https://wallet.example"),
    /loopback/,
  );
  await assert.rejects(
    verify(current, entry, async (number) => ({
      number,
      hash: advanced.verifiedAt.hash,
    })),
    /verification block changed/,
  );
  const changed = (number: number) =>
    JSON.stringify({
      ...report,
      deployment: { ...deployed, verifiedAt: { number, hash: blockHash } },
    });
  const invalidBlock = async (): Promise<never> => {
    throw new Error("Cannot query an out-of-range block");
  };
  for (const n of [
    deployed.checkpoint.number - 1,
    advanced.verifiedAt.number + 1,
  ])
    await assert.rejects(
      verifyServedFork(
        changed(n),
        current,
        origin,
        entry,
        invalidBlock,
        request,
      ),
      /outside this run/,
    );
  await assert.rejects(
    verifyServedFork(
      changed(advanced.verifiedAt.number),
      current,
      origin,
      entry,
      async (number) => ({ number, hash: blockHash }),
      request,
    ),
    /verification block changed/,
  );
  await assert.rejects(
    verify(current, sha256Hex("stale shell")),
    /entry page differs/,
  );
  await writeFile(binary, "other binary");
  await assert.rejects(
    verify(await ethereumForkManifest(site, source, advanced, [input])),
    /Fork manifest differs/,
  );
  assert.equal(served.size, 0);
  // HTTP 200 and the same entry page cannot hide a stale prover worker.
  await writeFile(
    join(site, "prover", starkProverVersion(), "stark-prover.js"),
    "// stale worker",
  );
  await assert.rejects(
    verify(),
    /Served wallet file differs.*stark-prover\.js/,
  );
});

test("fork evidence binds deployed code, checksummed site, prover, records and named builds to one checkout", async () => {
  const { run, fork, source, deployed, site, config, binary, input, report } =
    await forkInventory();
  assert.equal(report.format, "seal-ethereum-fork-evidence");
  assert.equal(report.commit, source.commit);
  assert.equal(report.sourceTree, source.sourceTree);
  assert.deepEqual(report.deployment.fork, {
    number: fork.blockNumber,
    hash: blockHash,
  });
  assert.deepEqual(report.deployment.verifiedAt, {
    number: height,
    hash: blockHash,
  });
  assert.deepEqual(report.deployment.positions, positions);
  assert.equal(report.deployment.poolManager, getAddress(release.poolManager));
  assert.equal(report.deployment.intentFillFeeBps, 0);
  assert.equal(report.deployment.contracts.length, contracts.length);
  for (const row of report.deployment.contracts) {
    assert.equal(row.codeHash, keccak256(codes.get(row.address)!));
    assert.ok(row.name && row.creationTx && blocks.has(row.creationTx));
  }
  for (const name of [
    "mainnet-config.json",
    "deployment-receipts.json",
    "relayer-pins.json",
  ])
    assert.equal(
      report.deployment.records[name],
      sha256Hex(await readFile(join(run, name))),
    );
  assert.equal(
    report.site.files["mainnet-config.json"],
    report.deployment.records["mainnet-config.json"],
  );
  assert.equal(report.prover?.sha256, report.site.files[report.prover!.path]);
  assert.equal(report.binaries[0].sha256, sha256Hex("test binary"));
  assert.deepEqual(report.missingBinaries, [
    "seal-intent-service",
    "seal-stark",
  ]);
  assert.doesNotMatch(
    JSON.stringify(report),
    /private-upstream|127\.0\.0\.1|rpcUrl|deployment-journal/,
  );

  const path = join(run, "evidence.json");
  await writeFile(path, JSON.stringify(report));
  for (const command of ["digest", "attach", "sign"]) {
    await assert.rejects(
      releaseCommand([command, "--manifest", path, "--signer", "fixture"]),
      /Expected a SEAL v2 release manifest/,
    );
  }
  assert.deepEqual(
    (await verifyRelease({ manifest: report } as unknown as SignedRelease))
      .problems,
    ["Not a SEAL release manifest"],
  );

  const make = (override: Partial<typeof deployed>, binaries = [input]) =>
    ethereumForkManifest(site, source, { ...deployed, ...override }, binaries);
  await assert.rejects(make({ fork: null }), /local Ethereum fork/);
  await assert.rejects(make({ target: "ethereum" }), /Wrong fork target/);
  await assert.rejects(
    make({ commit: "c".repeat(40) }),
    /Wrong deployment commit/,
  );
  await assert.rejects(
    make({ planSha256: "0".repeat(64) }),
    /Wrong Ethereum deployment profile/,
  );
  await assert.rejects(make({}, [input, input]), /Duplicate binary/);
  await assert.rejects(make({}, ["seal=" + binary]), /NAME:TARGET/);
  await writeFile(config, JSON.stringify(wallet));
  await assert.rejects(make({}), /differs from verified fork/);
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
