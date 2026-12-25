import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  Interface,
  JsonRpcProvider,
  Transaction,
  ZeroAddress,
  ZeroHash,
  concat,
  dataLength,
  getCreateAddress,
  keccak256,
  parseUnits,
  zeroPadValue,
  type Signer,
  type TransactionReceipt,
  type TransactionResponse,
} from "ethers";
import { JOURNAL_FILE, type JournalStep } from "../../lib/deploy-journal.ts";
import { listingFile } from "../../lib/ethereum-listings.ts";
import {
  assertRunCanStart,
  broadcastCreation,
  checkJournalOrder,
  deployProductionContracts,
} from "../../lib/production-deployment.ts";
import {
  baseFeeReserve,
  deploymentFees,
  deploymentGasLimit,
  includedCost,
  waitForGas,
} from "../../lib/production-fees.ts";
import { productionProfile } from "../../lib/production-profile.ts";
import {
  immutableRuntimeHash,
  verifyCreation,
} from "../../lib/production-runtime.ts";
import { launchAction } from "../../release/ethereum-activation.ts";

const address = (nonce: number) =>
  getCreateAddress({ from: ZeroAddress, nonce });
const ethereum = productionProfile("ethereum");
const base = productionProfile("base");

test("production profiles pin both accounts and the common deployment inventory", () => {
  for (const target of [ethereum, base]) {
    assert.equal(
      target.poolManager,
      "0x60e30eB6b7144e04C8D1636790f087D6f9Aa108f",
    );
    assert.equal(target.deployer, "0xDa498a7B790a01628C6b61401118FF25F92Aa1e8");
    assert.notEqual(target.poolManager, target.deployer);
  }
  assert.equal(ethereum.chainId, 1);
  assert.equal(base.chainId, 8453);
  assert.equal(ethereum.maxGwei, "0.3");
  assert.equal(base.maxGwei, "0.01");
  assert.deepEqual(base.creationCodeHashes, ethereum.creationCodeHashes);
  const names = Object.keys(base.creationCodeHashes);
  assert.equal(names.length, 18);
  assert.ok(names.every((name) => !/mock|test|fake/i.test(name)));
  assert.notEqual(ethereum.aavePool, base.aavePool);
  assert.notEqual(ethereum.weth, base.weth);
  assert.equal(ethereum.positions.length, 12);
  assert.deepEqual(
    base.positions.map((p) => [p.symbol, p.mode]),
    [
      ["ETH", "idle"],
      ["ETH", "aave"],
      ["USDC", "idle"],
      ["USDC", "aave"],
      ["WETH", "idle"],
      ["wstETH", "idle"],
      ["wstETH", "aave"],
    ],
  );
  const commit = "a".repeat(40);
  assert.notEqual(base.planSha256(commit), ethereum.planSha256(commit));
  assert.notEqual(base.planSha256(commit), base.planSha256("b".repeat(40)));
});

test("live deployments reject the wrong account before any journal or RPC use", async () => {
  for (const target of [ethereum, base]) {
    const signer = { getAddress: async () => address(7) } as Signer;
    await assert.rejects(
      deployProductionContracts(
        {} as JsonRpcProvider,
        signer,
        "",
        new Map(),
        target,
        {
          directory: "",
          commit: "a".repeat(40),
          identity: target.network,
          live: true,
          budget: 1n,
          limit: 2n,
          checking: () => assert.fail("reached transaction preparation"),
        },
      ),
      /Signing account differs from the production deployer/,
    );
  }
});

test("the unsigned Safe file is chain-specific and bound to its exact calls, manager and nonce", () => {
  const pool = address(2);
  const file = listingFile(
    pool,
    base.poolManager,
    base.positions,
    base.chainId,
  );
  const bytes = Buffer.from(JSON.stringify(file, null, 2) + "\n");
  assert.equal(file.chainId, "8453");
  const plan = launchAction(pool, bytes, 0n, base);
  assert.notEqual(plan.hash, launchAction(pool, bytes, 1n, base).hash);
  assert.throws(() => launchAction(pool, bytes, 0n, ethereum));
  assert.throws(() =>
    launchAction(pool, bytes, 0n, { ...base, poolManager: address(3) }),
  );
  file.transactions.pop();
  assert.throws(() =>
    launchAction(
      pool,
      Buffer.from(JSON.stringify(file, null, 2) + "\n"),
      0n,
      base,
    ),
  );
});

test("gas includes the tip and strictly excludes the ceiling through price spikes", async () => {
  const limit = parseUnits(ethereum.maxGwei, "gwei");
  const tips = [2n, 3n, limit * 6n, 0n];
  const prices = [limit, limit - 3n, limit * 2n, limit - 2n];
  let pauses = 0;
  const bid = await waitForGas(
    limit,
    async () => ({ base: prices.shift()!, tip: tips.shift()! }),
    undefined,
    async () => {
      pauses++;
    },
  );
  assert.equal(pauses, 3);
  assert.deepEqual(bid, { maxFeePerGas: limit - 1n, maxPriorityFeePerGas: 1n });
  const low = await waitForGas(limit, async () => ({
    base: 1n,
    tip: limit * 2n,
  }));
  assert.equal(low.maxPriorityFeePerGas, limit / 10n);
});

test("resuming a transaction preserves its original fee cap and tip", async () => {
  const bid = { maxFeePerGas: 90n, maxPriorityFeePerGas: 8n };
  let waiting = true;
  const sample = async () => ({ base: waiting ? 83n : 82n, tip: 1n });
  assert.deepEqual(
    await waitForGas(200n, sample, bid, async () => {
      waiting = false;
    }),
    bid,
  );
  assert.equal(waiting, false);
  await assert.rejects(waitForGas(90n, sample, bid), /Saved gas cap/);
  await assert.rejects(waitForGas(1n, sample), /positive/);
  await assert.rejects(
    waitForGas(200n, sample, { ...bid, maxPriorityFeePerGas: 91n }),
    /tip/,
  );
  await assert.rejects(
    waitForGas(200n, async () => ({ base: -1n, tip: 1n })),
    /network fees/,
  );
});

test("fee samples reject a stale live head, missing base fee and wrong chain", async () => {
  let timestamp = 1;
  let baseFeePerGas: bigint | null = 8n;
  const rpc = {
    send: async (method: string) => (method === "eth_chainId" ? "0x1" : "0x2"),
    getBlock: async () => ({ timestamp, baseFeePerGas }),
  } as unknown as JsonRpcProvider;
  await assert.rejects(deploymentFees(rpc, 1, true), /Stale/);
  assert.deepEqual(await deploymentFees(rpc, 1, false), { base: 8n, tip: 2n });
  timestamp = Math.floor(Date.now() / 1000);
  await assert.rejects(deploymentFees(rpc, 8453, true), /chain changed/);
  assert.deepEqual(await deploymentFees(rpc, 1, true), { base: 8n, tip: 2n });
  baseFeePerGas = null;
  await assert.rejects(deploymentFees(rpc, 1, true), /Missing/);
});

test("padded estimates must fit both the transaction cap and half the block", () => {
  assert.equal(deploymentGasLimit(101n, 122, 244n), 122n);
  for (const [estimate, cap, block] of [
    [0n, 100, 500n],
    [101n, 121, 244n],
    [101n, 122, 243n],
  ] as const)
    assert.throws(() => deploymentGasLimit(estimate, cap, block), /gas limits/);
});

test("Base reserves L1 data and operator charges, then reconciles at the mined block", async () => {
  const oracle = base.gasPriceOracle!;
  const abi = new Interface([
    "function getL1FeeUpperBound(uint256) view returns(uint256)",
    "function getOperatorFee(uint256) view returns(uint256)",
  ]);
  const tx = Transaction.from({
    type: 2,
    chainId: 8453,
    gasLimit: 100_000,
    data: "0x6020",
    maxFeePerGas: 50,
    maxPriorityFeePerGas: 1,
  });
  const receipt = {
    gasUsed: 53000n,
    gasPrice: 10n,
    blockNumber: 9,
    blockHash: ZeroHash,
    hash: keccak256("0x01"),
  } as TransactionReceipt;
  const raw = {
    transactionHash: receipt.hash,
    blockHash: ZeroHash,
    l1Fee: "0x7" as string | undefined,
  };
  const rpc = {
    getBlockNumber: async () => 5,
    send: async (method: string, params: string[]) => {
      assert.equal(method, "eth_getTransactionReceipt");
      assert.deepEqual(params, [receipt.hash]);
      return raw;
    },
    call: async (req: { to: string; data: string; blockTag: number }) => {
      assert.equal(req.to, oracle);
      const call = abi.parseTransaction(req)!;
      if (call.name === "getL1FeeUpperBound") {
        assert.equal(call.args[0], BigInt(dataLength(tx.unsignedSerialized)));
        assert.equal(req.blockTag, 5);
        return abi.encodeFunctionResult(call.name, [12]);
      }
      assert.equal(call.name, "getOperatorFee");
      assert.equal(
        call.args[0],
        req.blockTag === 5 ? tx.gasLimit : receipt.gasUsed,
      );
      assert.ok(req.blockTag === 5 || req.blockTag === 9);
      return abi.encodeFunctionResult(call.name, [3]);
    },
  } as unknown as JsonRpcProvider;
  assert.equal(await baseFeeReserve(rpc, oracle, tx), 30n);
  assert.equal(await includedCost(rpc, receipt, oracle, true), 530010n);
  assert.equal(await includedCost(rpc, receipt, oracle, false), 530000n);
  assert.equal(await includedCost(rpc, receipt, undefined, true), 530000n);
  raw.l1Fee = undefined;
  await assert.rejects(includedCost(rpc, receipt, oracle, true), /Base L1/);
  raw.l1Fee = "0x7";
  raw.blockHash = keccak256("0xff");
  await assert.rejects(includedCost(rpc, receipt, oracle, true), /Base L1/);
});

test("a resume must follow the ordered CREATE inventory and contiguous nonces", () => {
  const steps = Object.keys(ethereum.creationCodeHashes).map(
    (step, i) =>
      ({
        step,
        contract: step,
        kind: "deploy",
        nonce: 100 + i,
        status: "confirmed",
      }) as JournalStep,
  );
  checkJournalOrder(steps, 100);
  checkJournalOrder(steps.slice(0, 7), 100);
  for (const variant of [
    ...[0, 1, 2].map((i) => steps[i + 1]),
    { ...steps[0], kind: "call" as const },
    { ...steps[0], contract: "other" },
    { ...steps[0], nonce: 99 },
  ])
    assert.throws(() => checkJournalOrder([variant], 100), /order or nonce/);
  assert.throws(() => checkJournalOrder([...steps, steps[0]], 100), /length/);
  assert.throws(() => checkJournalOrder([], Number.MAX_SAFE_INTEGER), /nonce/);
});

test("ambiguous submissions reuse only the saved bytes and never advance to a new nonce", async () => {
  const raw = "0x020304";
  const hash = keccak256(raw);
  const known = { hash } as TransactionResponse;
  const pause = async () => {};
  for (const reason of ["timeout", "already known", "nonce too low"]) {
    let attempts = 0;
    await broadcastCreation(
      {
        async getTransaction(requested) {
          assert.equal(requested, hash);
          return known;
        },
        async broadcastTransaction(bytes) {
          assert.equal(bytes, raw);
          attempts++;
          throw new Error(reason);
        },
      },
      raw,
      async () => {},
      pause,
    );
    assert.equal(attempts, 1);
  }
  let checks = 0;
  const sent: string[] = [];
  await broadcastCreation(
    {
      async getTransaction() {
        return null;
      },
      async broadcastTransaction(bytes) {
        sent.push(bytes);
        if (sent.length === 1)
          throw new Error("max fee per gas less than block base fee");
        if (sent.length === 2) throw new Error("503 Service Unavailable");
        return known;
      },
    },
    raw,
    async () => {
      checks++;
    },
    pause,
  );
  assert.equal(checks, 3);
  assert.deepEqual(sent, [raw, raw, raw]);
});

test("unknown nonce conflicts, permanent errors and inconsistent RPC results stop submission", async () => {
  for (const reason of [
    "nonce too low",
    "insufficient funds",
    "different hash",
    "timeout",
  ]) {
    let attempts = 0;
    await assert.rejects(
      broadcastCreation(
        {
          async getTransaction() {
            return null;
          },
          async broadcastTransaction() {
            attempts++;
            if (reason === "different hash")
              return { hash: ZeroHash } as TransactionResponse;
            throw new Error(reason);
          },
        },
        "0x0203",
        async () => {},
        async () => {},
      ),
      reason === "different hash"
        ? /Unexpected transaction hash/
        : new RegExp(reason),
    );
    assert.equal(attempts, reason === "timeout" ? 4 : 1);
  }
});

test("runtime pinning substitutes all immutable words and rejects inconsistent layouts", () => {
  const field = (id: number, name: string) => ({
    id,
    name,
    mutability: "immutable",
  });
  const artifact = {
    abi: [],
    bytecode: { object: "0x60" },
    deployedBytecode: {
      object: concat(["0x60", ZeroHash, ZeroHash, ZeroHash]),
      immutableReferences: {
        11: [
          { start: 1, length: 32 },
          { start: 65, length: 32 },
        ],
        17: [{ start: 33, length: 32 }],
      },
    },
    ast: {
      absolutePath: "Sample.sol",
      nodes: [
        { name: "Sample", nodes: [field(111, "pool"), field(117, "token")] },
      ],
    },
  };
  const values = { pool: address(0), token: address(1) };
  const a = zeroPadValue(values.pool, 32),
    b = zeroPadValue(values.token, 32);
  assert.equal(
    immutableRuntimeHash("Sample", artifact, values),
    keccak256(concat(["0x60", a, b, a])),
  );
  assert.throws(
    () => immutableRuntimeHash("Sample", artifact, { pool: address(1) }),
    /immutable names/,
  );
  artifact.ast.nodes[0].nodes[1].id++;
  assert.throws(
    () => immutableRuntimeHash("Sample", artifact, values),
    /layout/,
  );
  artifact.ast.nodes[0].nodes[1].id--;
  artifact.deployedBytecode.immutableReferences[11][0].start = 90;
  assert.throws(
    () => immutableRuntimeHash("Sample", artifact, values),
    /offset/,
  );
});

test("each creation checks its canonical block, receipt, deployed code and constructor child", async () => {
  const name = "TransactVerifierP100T";
  const sender = address(0);
  const parent = address(1);
  const child = address(2);
  const hash = keccak256("0x01");
  const at = (role: string) => (role === name ? parent : child);
  const runtimes = new Map([
    [parent, keccak256("0x61")],
    [child, keccak256("0x62")],
  ]);
  const receipt = {
    status: 1,
    from: sender,
    to: null,
    contractAddress: parent,
    hash,
    blockNumber: 123,
    blockHash: ZeroHash,
    index: 0,
  } as TransactionReceipt;
  const codes = new Map([
    [parent, "0x61"],
    [child, "0x62"],
  ]);
  const block = { hash: ZeroHash, transactions: [hash] };
  const rpc = {
    async getCode(to: string, tag: number) {
      assert.equal(tag, 123);
      return codes.get(to)!;
    },
    async getBlock(tag: number) {
      assert.equal(tag, 123);
      return block;
    },
  } as unknown as JsonRpcProvider;
  const verify = (row = receipt) =>
    verifyCreation(rpc, { at, runtimes }, name, row, hash, sender);
  await verify();
  for (const changed of [
    { status: 0 },
    { from: child },
    { to: parent },
    { hash: ZeroHash },
    { contractAddress: child },
  ])
    await assert.rejects(
      verify({ ...receipt, ...changed } as TransactionReceipt),
      /receipt mismatch/,
    );
  for (const target of [child, parent]) {
    const saved = codes.get(target)!;
    codes.set(target, "0x");
    await assert.rejects(verify(), /runtime mismatch/);
    codes.set(target, saved);
  }
  block.transactions = [];
  await assert.rejects(verify(), /block changed/);
  block.transactions = [hash];
  block.hash = hash;
  await assert.rejects(verify(), /block changed/);
});

test("a new run refuses a chain that already runs Amsterdam, while a started run may resume", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "seal-amsterdam-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let reads = 0;
  const chain = (fields: Record<string, string | null>) => {
    const rpc = new JsonRpcProvider();
    rpc.send = async (method) => {
      if (method === "eth_config") throw new Error("Method unavailable");
      assert.equal(method, "eth_getBlockByNumber");
      reads++;
      return {
        number: "0x7b",
        hash: "0x" + "ab".repeat(32),
        gasLimit: "0x3938700",
        baseFeePerGas: "0x1",
        ...fields,
      };
    };
    t.after(() => rpc.destroy());
    return rpc;
  };
  const osaka = chain({});
  const amsterdam = chain({
    blockAccessListHash: "0x" + "cd".repeat(32),
    slotNumber: "0x1",
  });
  await assertRunCanStart(osaka);
  await assertRunCanStart(osaka, directory);
  // A client may return the new header fields as null before the fork.
  await assertRunCanStart(
    chain({ blockAccessListHash: null, slotNumber: null }),
  );
  await assert.rejects(assertRunCanStart(amsterdam), /Amsterdam/);
  await assert.rejects(assertRunCanStart(amsterdam, directory), /Amsterdam/);
  const journal = join(directory, JOURNAL_FILE);
  await writeFile(journal, JSON.stringify({ steps: [] }));
  await assert.rejects(assertRunCanStart(amsterdam, directory), /Amsterdam/);
  await writeFile(
    journal,
    JSON.stringify({ steps: [{ step: "Poseidon1KB16" }] }),
  );
  reads = 0;
  await assertRunCanStart(amsterdam, directory);
  assert.equal(reads, 0);
  await assert.rejects(assertRunCanStart(amsterdam), /Amsterdam/);
});

test("CLI refuses conflicting modes and manager overrides before any RPC call", () => {
  for (const [network, args, reason] of [
    ["base", ["--pool-manager", address(1)], /UNKNOWN_OPTION/],
    ["ethereum", ["--pool-manager", address(1)], /UNKNOWN_OPTION/],
    ["ethereum", ["--broadcast", "--fork"], /one deployment mode/],
    ["base", ["--broadcast", "--verify"], /one deployment mode/],
    ["ethereum", ["--finalize"], /--site/],
    ["ethereum", ["--site", "private-location"], /--site/],
    ["base", ["--nonce", "1"], /--nonce/],
    ["ethereum", ["--block", "123"], /--block only with --finalize/],
    ["base", ["--verify", "--block", "123"], /--block only with --finalize/],
    [
      "base",
      [
        "--margin",
        "private-location",
        "--directory",
        "run",
        "--finalize",
        "--block",
        "5",
      ],
      /--block only with --finalize/,
    ],
    [
      "ethereum",
      ["--finalize", "--site", "private-location", "--block", "0x10"],
      /decimal block number/,
    ],
    [
      "base",
      ["--finalize", "--site", "private-location", "--block", "0"],
      /decimal block number/,
    ],
  ] as const) {
    const secret = "never-print-this-in-an-error";
    const result = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "scripts/deploy/" + network + ".ts",
        ...args,
      ],
      {
        env: {
          ETHEREUM_MAINNET_RPC: secret,
          BASE_MAINNET_RPC: secret,
          SEAL_DEPLOYER_PRIVATE_KEY: secret,
        },
        encoding: "utf8",
        timeout: 10_000,
      },
    );
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, reason);
    assert.doesNotMatch(result.stderr, /private-location|never-print-this/);
  }
});
