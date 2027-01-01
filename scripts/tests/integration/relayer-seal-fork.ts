/**
 * `just test-relayer-fork`: the relayer (intent-service-rs) on the hash-based SealPool, on a local
 * Anvil fork of Ethereum mainnet, with real proofs from the pinned Node prover
 * (`releases/prover/seal-wasm/pkg`).
 *
 * By default it deploys a fresh pool as `just dev-fork` does. With `--rehearsal RUN`
 * it restores the finalized catalog on a separate chain 31337 and runs the release relayer.
 *  1. `/local-config.json` (the configuration the web app is served) and `GET /relay/info` name
 *     the same chain, pool, positions, executor and submission key.
 *  2. Alice's deposits, and a root committed over them (measured on its own here; a wallet's
 *     first spend of newer notes commits it inline).
 *  3. Alice (24 words, no signer) pays Bob through the relayer with two notes: a transfer that pays
 *     the relayer's fee note. The relayer stores the memo once the payment is mined; Bob's memo
 *     scan finds it in the relayer's memo store, and he claims it through the relayer.
 *     A root is committed over the payment first, so the claim is measured without the commit.
 *  4. Alice withdraws two notes' worth of ETH to an address through the relayer (public fee).
 *     Then Bob withdraws his fresh note at once: as the web app does, his wallet asks the quote
 *     with `newRoot` up front (the SDK proves only with the fee reviewed) and proves against the
 *     pool's current root; the relayer commits that root first and sends the withdrawal once the
 *     pool knows it, paying one fee.
 *  5. Alice merges eight notes through the relayer: the transact that pays its fee note, then the
 *     consolidation, each its own transaction.
 *  5b. Dave converts two idle ETH notes to Aave and two Aave notes back to idle, paying each
 *     fee from the converted asset. Each quote, payout and destination deposit agrees.
 *  6. Every relayed transaction is one proof, sent by the executor to the pool or adapter. Each memo is in
 *     `GET /memos/{memoHash}` and `GET /memos/feed`.
 *  7. A second client with Alice's words and no saved state rebuilds her balances from
 *     `GET /history/logs` alone: its RPC returns no pool log.
 *  8. Batch slots (route "batch"): the relayer restarts in test-subsidy with an ETH `testFee` that
 *     three slots pay a batch for and two do not. A slot Alice then sends directly is skipped
 *     (spent) and never charged. Carol pays Bob from a note newer than every committed root: her
 *     slot is quoted with `newRoot` up front, names the pool's current root, and the relayer
 *     commits that root at once. Dave's deposit then lands, and her slot still waits in the queue
 *     with Alice's withdrawal through blocks; Bob's claim makes three, and the relayer aggregates
 *     them with `seal-stark aggregate` and settles them in BatchSettlement's four transactions.
 *     Every slot settles, balances and notes follow, and the relayer's ETH and fee notes cover the
 *     gas it spent, the root commit included.
 *
 * With `--write-gas` (`just measure-gas`) it writes the receipts' gas to config/measured-gas.json.
 * The batch aggregates on this machine with the release `seal-stark` (`just measure-gas` builds it).
 * With `just measure-release-gas DIR`, use the native release for both the service and
 * the prover. Check the inventory against this commit before and after the run.
 * Nothing leaves the machine but the fork's reads of the upstream RPC.
 *
 * With --direct-expiry, use the first deposit to verify the relayer's
 * two-slot cutoff against a valid SDK transfer, then stop the fork.
 *
 * Upstream RPC: `ETHEREUM_MAINNET_RPC`, else the Ethereum profile's `publicRpc`.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import { tmpdir } from "node:os";
import {
  batchHost,
  gasArtifacts,
  gasBinaries,
} from "../../lib/batch-qualification.ts";
import { rehearsalFork } from "../../lib/rehearsal-fork.ts";
import {
  Contract,
  Interface,
  Wallet,
  ZeroAddress,
  getAddress,
  keccak256,
  parseEther,
  type Log,
  type Provider,
  type TransactionReceipt,
} from "ethers";
import {
  CONVERT_ADAPTER,
  DEFAULT_BATCH_TIER,
  DEFAULT_BATCH_WINDOW,
  MEMO_BYTES,
  PositionWallet,
  RelayerError,
  SEAL_POOL,
  batchQuote,
  decodePoolLog,
  memoryHistoryStore,
  nodeProve,
  positionId,
  relayClient,
  type PositionActionRelay,
  type PositionWalletState,
  type RelayOperation,
  type RelayQuote,
  type StarkHelpers,
} from "@seal-pool/sdk/stark";
import {
  measuredGasDigest,
  measuredGasSourceFiles,
} from "../../lib/measured-gas-sources.ts";
import { ethereumRelayOracles } from "../../lib/ethereum-relay-oracles.ts";
import {
  MAINNET,
  devKey,
  startForkEnvironment,
} from "../../lib/position-fork.ts";

const root = process.cwd();
const { values } = parseArgs({
  options: {
    rehearsal: { type: "string" },
    binaries: { type: "string" },
    threads: { type: "string" },
    "write-gas": { type: "boolean" },
    block: { type: "string" },
    "direct-expiry": { type: "boolean" },
  },
});
const writeGas = values["write-gas"] ?? false;
const directExpiry = values["direct-expiry"] ?? false;
const block = values.block === undefined ? undefined : Number(values.block);
if (block !== undefined) {
  assert.ok(
    writeGas && Number.isSafeInteger(block) && block > 0,
    "Use --block with --write-gas and a positive Ethereum block number",
  );
}
assert.ok(!directExpiry || !writeGas, "The expiry check does not measure gas");
const measuring = gasBinaries(values);
const artifacts = measuring && (await gasArtifacts(measuring));
if (measuring) await batchHost(measuring);
const rehearsal =
  values.rehearsal === undefined
    ? undefined
    : await rehearsalFork(resolve(values.rehearsal));
const directory = rehearsal
  ? await mkdtemp(join(tmpdir(), "seal-relayer-rehearsal-"))
  : resolve(root, ".local/relayer-seal-fork");
const exec = promisify(execFile);
// seal-core's SDK vector accounts (crates/seal-core/testdata/sdk-vectors.json): public test words.
const ALICE =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art";
const BOB =
  "absurd document sheriff demise dress october topic angry exact priority boat stay bleak divert boss raw option best history hunt unable toy exhaust face";
// BIP-39's published test vectors: public test words.
const CAROL =
  "legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth title";
const DAVE =
  "letter advice cage absurd amount doctor acoustic avoid letter advice cage absurd amount doctor acoustic avoid letter advice cage absurd amount doctor acoustic bless";

/** Notes one fee claim merges: one consolidation. */
const CLAIM_BATCH = 8;

type Prover = StarkHelpers & {
  proveTransact(witness: string): unknown;
  proveBatch(witness: string): unknown;
  proveConsolidate(witness: string): unknown;
};
async function loadProver(): Promise<Prover> {
  const pkg = join(root, "releases/prover/seal-wasm/pkg/");
  const wasm = await import(pathToFileURL(join(pkg, "seal_wasm.js")).href);
  wasm.initSync({ module: readFileSync(join(pkg, "seal_wasm_bg.wasm")) });
  return wasm as Prover;
}

const say = (text: string) => console.log(`\n== ${text}`);
const env = await startForkEnvironment(directory, {
  rehearsal,
  rehearsalBinaries: rehearsal ? values.binaries : undefined,
  batchRehearsal: measuring,
  web: false,
  fundTokens: false,
  maker: "off",
  // While it measures, the relayer quotes from its `actionGas` budgets.
  measuredGas: !writeGas,
  releaseRelayer: writeGas,
  block,
  log: (line) => console.log(line),
});
// A relayed action the relayer defers is waited for by the wallet: stop the whole run instead.
const watchdog = setTimeout(() => {
  console.error(
    "Timed out after 90 minutes: see the relayer's intent-service.log",
  );
  void env.stop().finally(() => process.exit(1));
}, 90 * 60_000);
watchdog.unref();
const { rpc, config } = env;
const seal = env.sealPool;
const pool = seal.contracts.pool;
const deploymentBlock: number = seal.config.deploymentBlock;
const base = env.service.url;
const get = async (path: string) => {
  const response = await fetch(new URL(path, base));
  assert.equal(response.status, 200, `GET ${path}`);
  return response.json() as Promise<any>;
};
const until = async <T>(
  what: string,
  check: () => Promise<T | undefined>,
  seconds = 180,
): Promise<T> => {
  for (let i = 0; i < seconds * 2; i++) {
    const value = await check();
    if (value !== undefined) return value;
    await new Promise((done) => setTimeout(done, 500));
  }
  throw new Error(`Timed out: ${what}`);
};

async function run() {
  say("1. the web app's configuration and the relayer agree");
  const info = await get("relay/info");
  assert.equal(info.stack, "hash-based");
  assert.equal(config.relayerUrl, base);
  assert.equal(BigInt(info.chainId), BigInt(config.chainId));
  assert.equal(getAddress(info.pool), getAddress(config.sealPool.pool));
  assert.equal(info.submissionKey, config.relayerSubmissionKey);
  assert.deepEqual(
    info.positions.map((p: { id: string }) => BigInt(p.id)),
    config.sealPool.positions.map((p: { id: string }) => BigInt(p.id)),
  );
  assert.deepEqual([...info.operations].sort(), [
    "consolidate",
    "convert",
    "transfer",
    "withdraw",
  ]);
  assert.equal(info.history.fromBlock, deploymentBlock);
  const executor = getAddress(info.relayer);
  console.log(
    `   pool ${pool}, executor ${executor}, ${info.positions.length} positions`,
  );

  const ETH = positionId(ZeroAddress, "idle");
  const prover = await loadProver();
  const prove = nodeProve(prover);
  // Alice and Bob share one address here, and the relayer admits one write per client every 15 s:
  // the client waits out its Retry-After and sends the same request again.
  const client = relayClient({
    url: base,
    chainId: BigInt(config.chainId),
    pool,
  });
  await client.info();
  const memos = client.memos;
  const quotes: RelayQuote[] = [];
  /** A relay for one action, keeping its quote; a consolidation's and a requote's too. */
  const relay = async (
    operation: RelayOperation,
    position: string,
    { newRoot = false }: { newRoot?: boolean } = {},
  ): Promise<PositionActionRelay> => {
    const quote = await client.quote(operation, position, { newRoot });
    quotes.push(quote);
    console.log(
      `   quote ${operation}: fee ${quote.fee}${quote.feeNote ? " (fee note)" : " (public)"}${quote.newRoot ? ", prices its root's commit" : ""}`,
    );
    return {
      ...client.relay(quote),
      requote: (newRoot) => relay(operation, position, { newRoot }),
      next: (op, at, next) => relay(op, at, next),
    };
  };
  const saved = new Map<string, PositionWalletState>();
  /** The last proof's time: a batch slot's own. */
  let lastProofMs = 0;
  const wallet = (
    name: string,
    words: string,
    options: { provider?: Provider; historyStore?: any } = {},
  ) =>
    new PositionWallet({
      chainId: BigInt(config.chainId),
      pool,
      deploymentBlock,
      positions: seal.config.positions,
      adapters: { convert: seal.contracts.convertAdapter },
      rpc: options.provider ?? rpc,
      historyStore: options.historyStore,
      words,
      helpers: prover,
      prove,
      memos,
      save: async (state) => void saved.set(name, state),
      pollMilliseconds: 500,
      onProof: (kind, proof) => {
        lastProofMs = proof.ms;
        console.log(`   ${kind} proof: ${(proof.ms / 1000).toFixed(1)} s`);
      },
    });
  const alice = wallet("alice", ALICE);
  const bob = wallet("bob", BOB);
  const shares = async (w: PositionWallet, id: string) =>
    (await w.balances()).find((b) => b.position.id === id)?.shares ?? 0n;
  const depositor = new Wallet(devKey(5), rpc);

  say("2. deposits, and a root over them");
  const deposits: string[] = [];
  const deposit = async (amount: bigint) => {
    const out = await alice.deposit(depositor, ETH, amount, 1n);
    deposits.push(out.transactionHash);
  };
  await deposit(parseEther("10"));
  if (!directExpiry) {
    for (let i = 1; i < 4; i++) await deposit(parseEther("10"));
    for (let i = 0; i < 9; i++) await deposit(parseEther("1"));
  }
  const poolAs = new Contract(pool, SEAL_POOL, depositor);
  /** `commitRoot` sent on its own: for the measurement, and to measure a spend without it. */
  const commitRoot = async () =>
    (await rpc.getTransactionReceipt(
      (await (await poolAs.commitRoot()).wait()).hash,
    ))!;
  const rootCommit = await commitRoot();
  console.log(`   commitRoot: ${rootCommit.gasUsed} gas`);
  if (directExpiry) {
    say("A valid transfer with one slot left is refused before acceptance");
    const short = relayClient({
      url: base,
      chainId: BigInt(config.chainId),
      pool,
      timeoutSeconds: 60,
      retryAfterLimitSeconds: 0,
    });
    const quote = await short.quote("transfer", ETH);
    const direct = short.relay(quote);
    const end = Number(direct.deadline);
    const nonce = () => rpc.getTransactionCount(executor, "pending");
    const before = await nonce();
    let response: number | undefined;
    let simulated:
      | {
          block: number;
          blockHash: string;
          timestamp: number;
          calldataHash: string;
        }
      | undefined;
    const lastSlot: PositionActionRelay = {
      ...direct,
      async submit(operation, proof, ...rest) {
        assert.equal(operation, "transfer");
        assert.equal(proof.method, "transact");
        assert.equal(BigInt(proof.expiry), direct.deadline);
        // The verified head can lead local time by up to 30 seconds. Leave
        // the wall clock two slots while moving only Anvil into the last one.
        const timestamp = end - 12;
        const wait = (timestamp - 27) * 1000 - Date.now();
        if (wait > 0) await new Promise((done) => setTimeout(done, wait));
        await rpc.send("evm_setIntervalMining", [0]);
        await rpc.send("evm_setNextBlockTimestamp", [timestamp]);
        await rpc.send("evm_mine", []);
        const head = (await rpc.getBlock("latest"))!;
        assert.equal(head.timestamp, timestamp);
        assert.equal(
          await rpc.call({
            from: executor,
            to: pool,
            data: proof.calldata,
            blockTag: head.number,
          }),
          "0x",
          "the pool verifies the exact transfer at this head",
        );
        assert.ok(head.hash);
        simulated = {
          block: head.number,
          blockHash: head.hash,
          timestamp,
          calldataHash: keccak256(proof.calldata),
        };
        await direct.submit(operation, proof, ...rest);
        assert.fail("the expiring transfer received an acceptance response");
      },
    };
    await assert.rejects(
      alice.transfer(
        undefined,
        ETH,
        parseEther("1"),
        bob.paymentAddress(),
        lastSlot,
      ),
      (error) => {
        if (!(error instanceof RelayerError)) return false;
        response = error.httpStatus;
        return error.message === "invalid_intent";
      },
    );
    assert.equal(response, 422);
    assert.ok(simulated);
    assert.ok(
      end - Math.floor(Date.now() / 1000) >= 24,
      "wall time alone would allow submission",
    );
    const state = (await short.status(quote.id)).state;
    const after = await nonce();
    assert.equal(state, "unknown");
    assert.equal(after, before, "no executor transaction");
    if (rehearsal)
      console.log(
        "DIRECT_EXPIRY " +
          JSON.stringify({
            manifestSha256: rehearsal.manifestSha256,
            ...simulated,
            deadline: end,
            response,
            state,
            nonce: [before, after],
          }),
      );
    console.log(
      "   verified by the pool, HTTP 422, no journal entry or executor nonce consumed",
    );
    return;
  }

  /** Whether `receipt` committed a root inline. */
  const commitsInline = (receipt: TransactionReceipt) =>
    receipt.logs.some(
      (log) => SEAL_POOL.parseLog(log)?.name === "RootCommitted",
    );

  // Each relayed action: its quote, its transactions, their receipts.
  const relayed = async (
    quote: RelayQuote,
  ): Promise<{ status: any; receipts: TransactionReceipt[] }> => {
    const status = await until(`${quote.operation} ${quote.id}`, async () => {
      const s = await get(`relay/status/${quote.id}`);
      if (s.executionState === "failed" || s.state === "failed")
        throw new Error(`${quote.operation} failed: ${JSON.stringify(s)}`);
      const done =
        s.executionState === "confirmed" &&
        (quote.operation !== "consolidate" ||
          s.followUp?.state === "confirmed");
      return done ? s : undefined;
    });
    const hashes = [status.transactionHash, status.followUp?.transactionHash]
      .filter(Boolean)
      .map(String);
    const receipts: TransactionReceipt[] = [];
    for (const hash of hashes)
      receipts.push(
        await until(`receipt ${hash}`, async () => {
          const r = await rpc.getTransactionReceipt(hash);
          return r ?? undefined;
        }),
      );
    for (const receipt of receipts) {
      assert.equal(receipt.status, 1);
      assert.equal(getAddress(receipt.from), executor);
      const tx = (await rpc.getTransaction(receipt.hash))!;
      if (quote.operation === "convert") {
        assert.equal(
          getAddress(receipt.to!),
          getAddress(seal.contracts.convertAdapter),
        );
        assert.equal(CONVERT_ADAPTER.parseTransaction(tx)?.name, "convert");
      } else {
        assert.equal(getAddress(receipt.to!), getAddress(pool));
        // One proof per transaction: no multicall, no unwrap.
        const call = SEAL_POOL.parseTransaction({ data: tx.data })!;
        assert.ok(["transact", "consolidate"].includes(call.name), call.name);
      }
    }
    return { status, receipts };
  };
  const memoHashes = (receipt: TransactionReceipt) =>
    receipt.logs
      .map((log) => SEAL_POOL.parseLog(log))
      .filter((p) => p && ["Transact", "Consolidate"].includes(p.name))
      .map((p) => String(p!.args.memoHash).toLowerCase());

  say("3. a relayed payment with two notes; Bob finds it by its memo");
  const noteShares = parseEther("10");
  const pay = (noteShares * 3n) / 2n;
  const paid = await alice.transfer(
    undefined,
    ETH,
    pay,
    bob.paymentAddress(),
    await relay("transfer", ETH),
  );
  assert.equal(paid.consolidations.length, 0);
  const transfer = await relayed(quotes.at(-1)!);
  const [paymentMemo] = memoHashes(transfer.receipts[0]);
  // The relayer keeps the memo of a mined action.
  await until("the payment's memo", async () =>
    (await memos.get(paymentMemo)) ? true : undefined,
  );
  await bob.sync();
  // The memo carries the pending note's opening, so the scan adds the note itself.
  assert.ok(
    bob.state.notes.some((n) => n.cm === paid.commitment.toLowerCase()),
    "Bob's memo scan finds the payment",
  );
  await bob.importPayment(paid.file);
  assert.ok(
    !commitsInline(transfer.receipts[0]),
    "Alice's notes are committed",
  );
  // Commit over the payment, so the claim is measured without the commit.
  await commitRoot();
  const claimQuote = await relay("transfer", ETH);
  await bob.claim(undefined, paid.commitment, claimQuote);
  const claim = await relayed(quotes.at(-1)!);
  assert.ok(!commitsInline(claim.receipts[0]));
  assert.equal(await shares(bob, ETH), pay - BigInt(claimQuote.fee!.shares));

  say(
    "3b. Bob withdraws his fresh note at once: the relayer commits its root, then sends it",
  );
  const bobTo = "0x00000000000000000000000000000000000b0b02";
  const bobBefore = await rpc.getBalance(bobTo);
  const freshFrom = await rpc.getBlockNumber();
  const bobHalf = (await shares(bob, ETH)) / 2n;
  // As the web app asks it: a note newer than every committed root is quoted with the inline
  // commit priced in, since the SDK proves only with the fee reviewed (`RelayFeeRoseError`).
  await bob.withdraw(
    undefined,
    ETH,
    bobHalf,
    bobTo,
    1n,
    await relay("withdraw", ETH, { newRoot: bob.commitsRoot(ETH, bobHalf) }),
  );
  const freshQuote = quotes.at(-1)!;
  assert.equal(freshQuote.newRoot, true, "the wallet asked the commit's quote");
  const bobOut = await relayed(freshQuote);
  // The relayer signs no spend that commits a root inline (#381): its executor sends `commitRoot`
  // first, and the withdrawal once the pool knows the root.
  assert.ok(
    !commitsInline(bobOut.receipts[0]),
    "the withdrawal commits no root",
  );
  const freshCommits = await rpc.getLogs({
    address: pool,
    topics: [SEAL_POOL.getEvent("RootCommitted")!.topicHash],
    fromBlock: freshFrom + 1,
    toBlock: bobOut.receipts[0].blockNumber,
  });
  assert.equal(freshCommits.length, 1, "one root commit for the withdrawal");
  const freshCommit = (await rpc.getTransaction(
    freshCommits[0].transactionHash,
  ))!;
  assert.equal(
    getAddress(freshCommit.from),
    executor,
    "the relayer committed it",
  );
  assert.equal(
    SEAL_POOL.parseTransaction({ data: freshCommit.data })!.name,
    "commitRoot",
  );
  assert.ok(
    freshCommits[0].blockNumber < bobOut.receipts[0].blockNumber,
    "the root is committed before the withdrawal is sent",
  );
  // One public fee, which priced the commit.
  const payout = bobOut.receipts[0].logs
    .map((log) => SEAL_POOL.parseLog(log))
    .find((p) => p?.name === "Payout")!;
  assert.equal(payout.args.fee, BigInt(freshQuote.fee));
  assert.ok((await rpc.getBalance(bobTo)) > bobBefore);

  say("4. a relayed withdrawal of two notes to an address");
  const recipient = "0x00000000000000000000000000000000000B0b01";
  const before = await rpc.getBalance(recipient);
  const out = (noteShares * 6n) / 5n;
  await alice.withdraw(
    undefined,
    ETH,
    out,
    recipient,
    1n,
    await relay("withdraw", ETH),
  );
  const withdraw = await relayed(quotes.at(-1)!);
  const received = (await rpc.getBalance(recipient)) - before;
  assert.ok(received > 0n, "the withdrawal arrives");
  console.log(`   ${received} wei arrived`);
  assert.ok(
    !commitsInline(withdraw.receipts[0]),
    "Alice's notes are committed",
  );

  say("5. a relayed consolidation of eight notes");
  const held = (await alice.balances()).find((b) => b.position.id === ETH)!;
  assert.ok(held.notes > CLAIM_BATCH, `${held.notes} notes`);
  // Commit over the withdrawal's change, so the merge is measured without the commit.
  await commitRoot();
  const merge = await alice.consolidate(
    undefined,
    ETH,
    await relay("consolidate", ETH),
  );
  assert.equal(merge.notes, CLAIM_BATCH);
  const consolidation = await relayed(quotes.at(-1)!);
  assert.equal(consolidation.receipts.length, 2, "the payment, then the merge");
  assert.ok(
    !commitsInline(consolidation.receipts[0]),
    "the merge's notes are committed",
  );
  assert.equal(
    SEAL_POOL.parseTransaction({
      data: (await rpc.getTransaction(consolidation.receipts[1].hash))!.data,
    })!.name,
    "consolidate",
  );
  assert.equal(
    await shares(alice, ETH),
    held.shares - BigInt(quotes.at(-1)!.fee),
  );

  say("5b. two-note ETH conversions in both directions through the relayer");
  const ETH_AAVE = positionId(ZeroAddress, "aave");
  const pricing = (await get("relay/info")).pricing;
  const source = writeGas ? "config" : "measured";
  const executorGas = env.service.runtime.actionGas.convert;
  assert.ok(executorGas);
  let pricedGas = executorGas;
  if (!writeGas) {
    const report = JSON.parse(
      readFileSync(join(root, "config/measured-gas.json"), "utf8"),
    );
    const forms = report.measurements.filter(
      (row: { operation: string; relayed: boolean; notes: number }) =>
        row.operation === "convert" && row.relayed && row.notes === 2,
    );
    assert.equal(forms.length, 2);
    assert.equal(pricing.measuredGasDigest, report.sources.digest);
    assert.equal(pricing.measuredGasAllowanceBps, 11_500);
    const worst = Math.max(...forms.map((row: { gas: number }) => row.gas));
    pricedGas = Math.ceil((worst * 11_500) / 10_000);
    assert.ok(pricedGas < executorGas, "the quote should use the receipts");
  }
  assert.equal(pricing.operations.convert.gasSource, source);
  assert.equal(pricing.operations.convert.gas, pricedGas);
  console.log(`   conversion pricing: ${source}, ${pricedGas} gas`);
  // Profitable quotes round up to the smallest USDC unit even when the
  // fee is paid in ETH. Recompute both legs from the feeds at the quoted block.
  const checkConversionFee = async (
    quote: RelayQuote,
    network: bigint,
    total: bigint,
  ) => {
    const cost = quote.networkCost;
    assert.equal(cost.priceSource, "onchain-feeds");
    const blockTag = Number(cost.blockNumber);
    assert.equal((await rpc.getBlock(blockTag))?.hash, cost.blockHash);
    const feedPrice = async ({
      address,
      decimals,
    }: {
      address: string;
      decimals: number;
    }) => {
      const feed = new Contract(
        address,
        [
          "function decimals() view returns (uint8)",
          "function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)",
        ],
        rpc,
      );
      const [, answer] = await feed.latestRoundData({ blockTag });
      assert.ok(answer > 0n);
      assert.equal(Number(await feed.decimals({ blockTag })), decimals);
      return BigInt(answer) * 10n ** BigInt(18 - decimals);
    };
    const policy = ethereumRelayOracles();
    const usdc = Object.values(policy.assets).find(
      (asset) => asset.symbol === "USDC",
    )!;
    const [ethUsd, usdcUsd] = await Promise.all([
      feedPrice(policy.nativeUsd[0]),
      feedPrice(usdc.usd[0]),
    ]);
    const ceil = (n: bigint, d: bigint) => (n + d - 1n) / d;
    const unit = 10n ** 18n;
    const micros = 10n ** BigInt(usdc.decimals);
    const asUsdc = (wei: bigint) =>
      ceil(ceil(wei * ethUsd, unit) * micros, usdcUsd);
    const charged = asUsdc(total);
    const fee = ceil(ceil(charged * usdcUsd, micros) * unit, ethUsd);
    assert.equal(cost.estimatedUsdc, asUsdc(network).toString());
    assert.equal(cost.usdcAmount, charged.toString());
    assert.equal(cost.feeTokenAmount, fee.toString());
    assert.equal(quote.fee, fee.toString());
  };
  const dave = wallet("dave", DAVE);
  const convert = async (from: string, to: string) => {
    const input = (await dave.balances()).find((b) => b.position.id === from);
    assert.ok(input && input.shares > 0n);
    assert.equal(input.notes, 2);
    assert.equal(await shares(dave, to), 0n);
    await commitRoot();
    const action = await dave.convert(
      undefined,
      from,
      to,
      input.shares,
      1n,
      await relay("convert", from),
    );
    assert.equal(action.consolidations.length, 0);
    const quote = quotes.at(-1)!;
    assert.equal(quote.operation, "convert");
    assert.equal(quote.newRoot, false);
    const cost = quote.networkCost;
    assert.equal(cost.gasSource, source);
    assert.equal(cost.gas, pricedGas);
    assert.equal(cost.claimWei, "0");
    // There is no fee note or root charge on either leg.
    const network = BigInt(pricedGas) * BigInt(String(cost.gasPriceWei));
    const service =
      (network * BigInt(String(cost.serviceMarkupBps)) + 9_999n) / 10_000n +
      BigInt(String(cost.minimumProfitWei));
    assert.equal(cost.executionWei, network.toString());
    assert.equal(cost.totalWei, network.toString());
    assert.equal(cost.serviceWei, service.toString());
    await checkConversionFee(quote, network, network + service);
    const result = await relayed(quote);
    assert.equal(result.receipts.length, 1);
    const receipt = result.receipts[0];
    assert.equal(receipt.hash, action.transactionHash);
    assert.ok(!commitsInline(receipt));
    const event = (address: string, name: string) => {
      const abi = address === pool ? SEAL_POOL : CONVERT_ADAPTER;
      const events = receipt.logs
        .filter((log) => log.address === getAddress(address))
        .map((log) => abi.parseLog(log))
        .filter((log) => log?.name === name);
      assert.equal(events.length, 1, name);
      return events[0]!.args;
    };
    const adapter = seal.contracts.convertAdapter;
    const converted = event(adapter, "Converted");
    const paid = event(pool, "Payout");
    const minted = event(pool, "Deposit");
    assert.equal(paid.positionId, BigInt(from));
    assert.equal(paid.recipient, getAddress(adapter));
    assert.equal(paid.relayer, executor);
    assert.equal(paid.shares, input.shares);
    assert.equal(paid.fee, BigInt(quote.fee));
    assert.ok(paid.fee > 0n && paid.assets > paid.fee);
    assert.equal(converted.fromPosition, BigInt(from));
    assert.equal(converted.toPosition, BigInt(to));
    assert.equal(converted.sharesIn, input.shares);
    assert.equal(converted.amount, paid.assets - paid.fee);
    assert.equal(minted.positionId, BigInt(to));
    assert.equal(minted.amount, converted.amount);
    assert.equal(minted.commitment, converted.commitment);
    assert.equal(minted.shares, converted.sharesOut);
    assert.ok(minted.shares > 0n);
    assert.equal(await shares(dave, from), 0n);
    assert.equal(await shares(dave, to), minted.shares);
    console.log(
      `   ${from === ETH ? "idle to Aave" : "Aave to idle"}: ${receipt.gasUsed} gas, ${paid.fee} wei paid`,
    );
    return receipt;
  };
  await dave.deposit(depositor, ETH, parseEther("1"), 1n);
  await dave.deposit(depositor, ETH, parseEther("2"), 1n);
  const intoAave = await convert(ETH, ETH_AAVE);
  // The converted note and one fresh Aave deposit pay for the reverse leg.
  await dave.deposit(depositor, ETH_AAVE, parseEther("1"), 1n);
  const intoIdle = await convert(ETH_AAVE, ETH);

  say("6. the memo store holds every relayed action's memo");
  const actions = [
    ...transfer.receipts,
    ...claim.receipts,
    ...bobOut.receipts,
    ...withdraw.receipts,
    ...consolidation.receipts,
    intoAave,
    intoIdle,
  ].flatMap(memoHashes);
  // The relayer stores memos off its queue once each transaction is mined.
  for (const hash of actions) {
    const memo = await until(`memo ${hash}`, async () => {
      const response = await fetch(new URL(`memos/${hash}`, base));
      if (response.status === 404) return undefined;
      assert.equal(response.status, 200, hash);
      return response.arrayBuffer();
    });
    assert.equal(memo.byteLength, MEMO_BYTES);
  }
  // Finality on Anvil trails the head by 64 blocks. Advance height only.
  // Anvil's default interval puts the next fee quote up to 80 seconds in
  // the future, beyond the relayer's 30-second clock tolerance.
  await rpc.send("anvil_mine", ["0x50", "0x0"]);
  const feed = await until("the memo feed", async () => {
    const body = await get("memos/feed?after=0&limit=100");
    const listed = new Set(
      body.entries.map((e: { memoHash: string }) => e.memoHash.toLowerCase()),
    );
    return actions.every((h) => listed.has(h)) ? body : undefined;
  });
  console.log(`   ${actions.length} memos, ${feed.entries.length} in the feed`);

  say(
    "7. a second client rebuilds Alice from her words and the relayer's history",
  );
  const expected = (await alice.balances()).map((b) => [
    b.position.id,
    b.shares,
  ]);
  const head = await rpc.getBlockNumber();
  const poolLogs = await rpc.getLogs({
    address: pool,
    fromBlock: deploymentBlock,
    toBlock: head,
  });
  const history = await until("the relayer's history", async () => {
    const logs: any[] = [];
    let after = 0;
    let page: any;
    do {
      page = await get(`history/logs?after=${after}&limit=1000`);
      logs.push(...page.logs);
      after = page.next ?? after;
    } while (page.next && page.logs.length);
    return logs.length === poolLogs.length ? { page, logs } : undefined;
  });
  // Decoded by this SDK, which reads `PayoutDeferred`: a snapshot without the mark is one an older
  // wallet saved, and is read again from the deployment (Alice's withdrawals put Payouts in it).
  const snapshot = {
    includesDeferred: true as const,
    chainId: Number(config.chainId),
    pool: pool.toLowerCase(),
    from: deploymentBlock,
    through: history.page.through,
    hash: history.page.hash,
    logs: history.logs
      .map((log) =>
        decodePoolLog({
          address: pool,
          topics: log.topics,
          data: log.data,
          blockNumber: log.block,
          blockHash: log.blockHash,
          index: log.index,
          transactionHash: log.transactionHash,
          transactionIndex: log.transactionIndex,
          removed: false,
        } as unknown as Log),
      )
      .filter((event) => event !== undefined),
  };
  const store = memoryHistoryStore();
  await store.replace(snapshot);
  // The second client's RPC: every log it asks for is counted, and none may be the pool's.
  let poolLogsFromRpc = 0;
  const provider = new Proxy(rpc, {
    get(target, key) {
      if (key === "getLogs")
        return async (filter: any) => {
          const logs = await target.getLogs(filter);
          poolLogsFromRpc += logs.length;
          return logs;
        };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const recovered = wallet("alice-recovered", ALICE, {
    provider,
    historyStore: store,
  });
  await recovered.sync();
  assert.deepEqual(
    (await recovered.balances()).map((b) => [b.position.id, b.shares]),
    expected,
  );
  assert.equal(poolLogsFromRpc, 0, "every pool log came from the relayer");
  console.log(
    `   ${history.logs.length} logs through block ${history.page.through}; balances match`,
  );

  say(
    "8. batch slots: queued until their fees pay for a batch, then settled together",
  );
  // The direct flows above are priced as on Ethereum (`profitable`). The batch section restarts
  // the relayer in `test-subsidy` (still signing) with an ETH `testFee` sized so that the planned
  // slots, and no fewer, pay for the batch at the fork's price; a one-wei base fee holds that
  // price at the tip while the slots wait.
  await rpc.send("anvil_setNextBlockBaseFeePerGas", ["0x1"]);
  await rpc.send("evm_mine", []);
  const batchInfo = (await client.info()).batch;
  assert.ok(batchInfo, "the relayer runs the batch route");
  assert.deepEqual([...batchInfo.operations].sort(), ["transfer", "withdraw"]);
  // Batch transactions come from the relayer's own batch signer, which the executor funds.
  // The SDK reads only what a wallet needs of the section: the signer is in the raw answer.
  const batchSigner = getAddress((await get("relay/info")).batch.signer);
  assert.notEqual(batchSigner, executor);
  // A batch quote discloses its price, its claim share and its slot's share of a batch of its
  // tier: one answer holds every tier at every wait.
  const probeQuote = batchQuote(
    await client.batchQuotes("transfer", ETH),
    DEFAULT_BATCH_TIER,
    DEFAULT_BATCH_WINDOW,
  ) as any;
  assert.ok(probeQuote, "the default slot is quoted");
  const probe = probeQuote.networkCost;
  // A slot over the pool's current root pays its commit on top, in the same ratio at any fee.
  const freshProbe = batchQuote(
    await client.batchQuotes("transfer", ETH, { newRoot: true }),
    DEFAULT_BATCH_TIER,
    DEFAULT_BATCH_WINDOW,
  ) as any;
  assert.ok(freshProbe, "the default fresh-root slot is quoted");
  const probeFee = BigInt(probeQuote.fee);
  const rootShare = BigInt(freshProbe.fee) - probeFee;
  assert.ok(rootShare > 0n, "a newRoot slot pays for its root's commit");
  const withRoot = (fee: bigint) =>
    fee + (fee * rootShare + probeFee - 1n) / probeFee;
  const tier = BigInt(probeQuote.tier);
  const price = BigInt(probe.gasPriceWei);
  const claimWei = BigInt(probe.claimWei);
  const marginBps = BigInt(probe.serviceMarkupBps);
  // `cost(n)` (intent-service-rs batch::pricing): the four transactions for n slots and one
  // root-commit allowance at the price, plus each fee note's claim share, with the margin.
  const FIXED = 15_960_000n;
  const PER_SLOT = 279_208n;
  const commitAllowance = BigInt(probe.gas) * tier - FIXED - tier * PER_SLOT;
  const needed = (slots: bigint, notes: bigint) =>
    (((FIXED + PER_SLOT * slots + commitAllowance) * price + notes * claimWei) *
      (10_000n + marginBps)) /
    10_000n;
  // The batch: Carol's payment over the pool's current root (a fee note, and its root's commit),
  // Alice's withdrawal (public fee) and Bob's claim (fee note). The first two fall short of a
  // batch, all three pay for it: the fee sits between the two, in ratio.
  const PLANNED = 3;
  const low = (needed(3n, 2n) * probeFee) / (3n * probeFee + rootShare);
  const high = (needed(2n, 1n) * probeFee) / (2n * probeFee + rootShare);
  assert.ok(low < high, "a fee exists that three slots pay and two do not");
  const testFee = BigInt(Math.floor(Math.sqrt(Number(low) * Number(high))));
  console.log(
    `   price ${price} wei/gas, claim share ${claimWei} wei: slot fee ${testFee} wei (three slots need ${low} each, two ${high})`,
  );
  const runtimePath = join(directory, "service/config.json");
  const runtime = JSON.parse(await readFile(runtimePath, "utf8"));
  runtime.mode = "test-subsidy";
  runtime.assets[ZeroAddress].testFee = testFee.toString();
  runtime.overrides.maxTransactionWei = parseEther("1").toString();
  runtime.batch = {
    ...runtime.batch,
    threads: measuring?.batch.threads ?? 4,
    aggregateTimeoutSeconds: 1800,
  };
  await writeFile(runtimePath, JSON.stringify(runtime, null, 2) + "\n", {
    mode: 0o600,
  });
  await env.service.restart();
  assert.ok(
    (await client.info()).batch,
    "the batch route runs after the restart",
  );

  /** A batch relay for one action; its requote keeps the route. */
  const batchRelay = async (
    operation: RelayOperation,
    position: string,
    { newRoot = false }: { newRoot?: boolean } = {},
  ): Promise<PositionActionRelay> => {
    const quote = batchQuote(
      await client.batchQuotes(operation, position, { newRoot }),
      DEFAULT_BATCH_TIER,
      DEFAULT_BATCH_WINDOW,
    );
    assert.ok(quote, "the default slot is quoted");
    // A fee note is the fee's shares, one more for rounding; a public fee is the fee itself. A
    // slot over the pool's current root adds its commit's share.
    const base = quote.newRoot ? withRoot(testFee) : testFee;
    const slack =
      (quote.feeNote ? 1n : 0n) + (quote.newRoot ? base / 1000n + 2n : 0n);
    assert.ok(
      BigInt(quote.fee) - base <= slack && base - BigInt(quote.fee) <= slack,
      `batch fee ${quote.fee}, expected ${base}`,
    );
    quotes.push(quote);
    return {
      ...client.relay(quote),
      requote: (newRoot) => batchRelay(operation, position, { newRoot }),
      next: (op, at, next) => relay(op, at, next),
    };
  };
  // Fresh notes for the slots, a payment for Bob to claim, and a root over them.
  for (let i = 0; i < 4; i++) await deposit(parseEther("2"));
  const toClaim = await alice.transfer(
    undefined,
    ETH,
    parseEther("1.5"),
    bob.paymentAddress(),
    await relay("transfer", ETH),
  );
  await relayed(quotes.at(-1)!);
  await bob.sync();
  await bob.importPayment(toClaim.file);
  await commitRoot();

  // A slot Alice then sends directly: the direct transaction spends its notes first, so the
  // relayer skips the queued slot, and never charges it.
  const dropped = await alice.transfer(
    undefined,
    ETH,
    parseEther("0.5"),
    bob.paymentAddress(),
    await batchRelay("transfer", ETH),
  );
  assert.ok(dropped.batch && !dropped.transactionHash, "the slot is queued");
  assert.equal(dropped.batch.status?.state, "queued");
  await alice.sendNow(dropped.batch.inFlightId, await relay("transfer", ETH));
  await relayed(quotes.at(-1)!);
  const skipped = await alice.followBatch(dropped.batch.inFlightId, client, {
    pollMilliseconds: 1000,
  });
  assert.equal(skipped.state, "skipped");
  assert.equal(skipped.reason, "spent");
  assert.equal(skipped.transactionHash, undefined);
  console.log(
    "   the slot sent directly instead: skipped (spent), never charged",
  );
  await commitRoot();
  // Carol's note, newer than every committed root.
  const carol = wallet("carol", CAROL);
  await carol.deposit(depositor, ETH, parseEther("1"), 1n);

  // The batch. Everything the executor spends or earns from here on is the batch's.
  const weth = new Contract(
    MAINNET.weth,
    ["function balanceOf(address) view returns (uint256)"],
    rpc,
  );
  const executorEth =
    (await rpc.getBalance(executor)) + (await rpc.getBalance(batchSigner));
  const executorWeth: bigint = await weth.balanceOf(executor);
  const firstBlock = await rpc.getBlockNumber();
  const aliceBefore = await shares(alice, ETH);
  const bobBefore2 = await shares(bob, ETH);
  const carolBefore = await shares(carol, ETH);
  const batchTo = "0x00000000000000000000000000000000000b0b03";
  const batchToBefore = await rpc.getBalance(batchTo);
  interface Slot {
    name: string;
    wallet: PositionWallet;
    proveMs: number;
    fee: bigint;
    queuedAt: number;
    inFlightId: string;
    quoteId: string;
    seen: Record<string, number>;
  }
  const slots: Slot[] = [];
  const queue = async (
    name: string,
    w: PositionWallet,
    send: (relay: PositionActionRelay) => Promise<{
      batch?: {
        inFlightId: string;
        quoteId?: string;
        status?: { state: string };
      };
    }>,
    operation: RelayOperation,
    { newRoot = false }: { newRoot?: boolean } = {},
  ) => {
    const sent = await send(await batchRelay(operation, ETH, { newRoot }));
    assert.ok(sent.batch?.quoteId, `${name} is queued`);
    assert.equal(sent.batch.status?.state, "queued");
    slots.push({
      name,
      wallet: w,
      proveMs: lastProofMs,
      fee: BigInt(quotes.at(-1)!.fee),
      queuedAt: Date.now(),
      inFlightId: sent.batch.inFlightId,
      quoteId: sent.batch.quoteId,
      seen: {},
    });
    console.log(`   ${name} queued`);
  };
  const withdrawn = parseEther("0.7");
  const batchPay = parseEther("0.8");
  let paidInBatch: Awaited<ReturnType<PositionWallet["transfer"]>> | undefined;
  // Carol's slot proves against the pool's current root, which no one has committed: as the web
  // app asks it, her slot is quoted with that root's commit priced in.
  const freshRoot: string = await poolAs.currentRoot();
  assert.equal(await poolAs.knownRoot(freshRoot), false);
  await queue(
    "transfer",
    carol,
    async (r) =>
      (paidInBatch = await carol.transfer(
        undefined,
        ETH,
        batchPay,
        bob.paymentAddress(),
        r,
      )),
    "transfer",
    { newRoot: carol.commitsRoot(ETH, batchPay) },
  );
  assert.ok(
    quotes.at(-1)!.newRoot,
    "Carol's slot names the pool's current root",
  );
  // The relayer commits that root at once, so no later note can strand the slot.
  const committed = await until(
    "the relayer commits the slot's root",
    async () => ((await poolAs.knownRoot(freshRoot)) ? true : undefined),
    60,
  ).catch(() => false);
  // Then an unrelated note lands: Dave's deposit moves the pool's current root on.
  await dave.deposit(depositor, ETH, parseEther("0.1"), 1n);
  assert.notEqual(await poolAs.currentRoot(), freshRoot);
  await queue(
    "withdraw",
    alice,
    (r) => alice.withdraw(undefined, ETH, withdrawn, batchTo, 1n, r),
    "withdraw",
  );
  // Two slots do not pay for a batch: they wait through blocks the engine runs on, Carol's too.
  const waitFrom = await rpc.getBlockNumber();
  await until("two more blocks", async () =>
    (await rpc.getBlockNumber()) >= waitFrom + 2 ? true : undefined,
  );
  for (const slot of slots) {
    const status = await client.status(slot.quoteId);
    assert.equal(
      status.state,
      "queued",
      `${slot.name}: ${JSON.stringify(status)}`,
    );
  }
  assert.ok(committed, "the relayer committed the slot's root");
  const commits = (
    await rpc.getLogs({
      address: pool,
      topics: [SEAL_POOL.getEvent("RootCommitted")!.topicHash],
      fromBlock: firstBlock + 1,
    })
  ).filter((log) => SEAL_POOL.parseLog(log)!.args.root === freshRoot);
  assert.equal(commits.length, 1);
  const commitTx = (await rpc.getTransaction(commits[0].transactionHash))!;
  assert.equal(getAddress(commitTx.from), executor, "the relayer committed it");
  assert.equal(
    SEAL_POOL.parseTransaction({ data: commitTx.data })!.name,
    "commitRoot",
  );
  console.log(
    "   Carol's root was committed by the relayer at once; after Dave's deposit, two slots wait: their fees do not pay for a batch",
  );
  await queue(
    "claim",
    bob,
    (r) => bob.claim(undefined, toClaim.commitment, r),
    "transfer",
  );
  // The relayer's states of every slot at once; then each wallet takes its settled slots in, one
  // at a time (a wallet runs one operation at a time).
  const finals = await Promise.all(
    slots.map((slot) =>
      client.followBatch(slot.quoteId, {
        pollMilliseconds: 1000,
        onStatus: (status) => {
          slot.seen[status.state] ??= Date.now();
          console.log(
            `   ${slot.name}: ${status.state}${status.reason ? ` (${status.reason})` : ""}`,
          );
        },
      }),
    ),
  );
  for (const slot of slots)
    assert.equal(
      (await slot.wallet.followBatch(slot.inFlightId, client)).state,
      "settled",
      slot.name,
    );
  for (const [i, status] of finals.entries())
    assert.equal(
      status.state,
      "settled",
      `${slots[i].name}: ${JSON.stringify(status)}`,
    );
  const settleHash = finals[0].transactionHash!;
  assert.ok(
    finals.every((s) => s.transactionHash === settleHash),
    "one settlement",
  );

  // The four transactions: both halves of the root proof's inputs, its certification, and the
  // settlement, each from the batch signer to BatchSettlement. The executor sends nothing for
  // the batch but the batch signer's top-up, and Carol's root commit before it.
  const settlement = getAddress(seal.contracts.batchSettlement);
  const BATCH = new Interface([
    "function authenticateCompact(bool fri, bytes packet)",
    "function certify(bytes proof, bytes32 digest)",
    "function settle(address pool, bytes proof, bytes packed, (address recipient, address relayer, uint256 fee, bytes32 memoHash, bytes32 hint, uint256 expiry)[] slots)",
    "event BatchSubmitted(bytes32 indexed digest, uint256 settled, uint256 skipped)",
  ]);
  const settleReceipt = (await rpc.getTransactionReceipt(settleHash))!;
  const sent: TransactionReceipt[] = [];
  for (let n = firstBlock + 1; n <= settleReceipt.blockNumber; n++) {
    const block = (await rpc.getBlock(n, true))!;
    for (const tx of block.prefetchedTransactions) {
      if (getAddress(tx.from) === batchSigner)
        sent.push((await rpc.getTransactionReceipt(tx.hash))!);
      else if (getAddress(tx.from) === executor && tx.hash !== commitTx.hash)
        assert.equal(getAddress(tx.to!), batchSigner, "only the top-up");
    }
  }
  const methods = await Promise.all(
    sent.map(async (r) => {
      assert.equal(
        getAddress(r.to!),
        settlement,
        "only the batch's transactions",
      );
      assert.equal(r.status, 1);
      const call = BATCH.parseTransaction({
        data: (await rpc.getTransaction(r.hash))!.data,
      })!;
      return call.name === "authenticateCompact"
        ? `authenticateCompact(${call.args.fri ? "fri" : "inputs"})`
        : call.name;
    }),
  );
  assert.deepEqual(methods, [
    "authenticateCompact(inputs)",
    "authenticateCompact(fri)",
    "certify",
    "settle",
  ]);
  const submitted = settleReceipt.logs
    .filter((log) => getAddress(log.address) === getAddress(pool))
    .map((log) => BATCH.parseLog(log))
    .find((p) => p?.name === "BatchSubmitted")!;
  assert.equal(submitted.args.settled, BigInt(PLANNED));
  assert.equal(submitted.args.skipped, 0n);

  // Read the completed cohort through the SDK. A previous cached report
  // can still show a batch in flight when the receipt first arrives.
  const batchHistory = await until(
    "batch history at settlement",
    async () => {
      const state = await client.batch();
      if (
        !state.enabled ||
        state.block < settleReceipt.blockNumber ||
        state.inFlight ||
        !state.history.batches24h
      )
        return;
      return state.history;
    },
    60,
  );
  assert.equal(batchHistory.batches24h, 1);
  assert.equal(batchHistory.settled24h, PLANNED);
  assert.equal(batchHistory.admitted24h, PLANNED + 1); // Includes Alice's skipped slot.
  const { aggregationSeconds } = batchHistory;
  assert.ok(aggregationSeconds !== null && aggregationSeconds > 0);
  const timing = {
    threads: runtime.batch.threads,
    aggregateTimeoutSeconds: runtime.batch.aggregateTimeoutSeconds,
    aggregationSeconds,
  };
  console.log(
    `   aggregation: ${aggregationSeconds} s, ${timing.threads} threads, ${timing.aggregateTimeoutSeconds} s timeout`,
  );

  // Balances and notes.
  const fee = (name: string) => slots.find((slot) => slot.name === name)!.fee;
  const batchPayout = settleReceipt.logs
    .map((log) => SEAL_POOL.parseLog(log))
    .find((p) => p?.name === "Payout")!;
  assert.equal(getAddress(batchPayout.args.recipient), getAddress(batchTo));
  assert.equal(getAddress(batchPayout.args.relayer), executor);
  assert.equal(batchPayout.args.fee, fee("withdraw"));
  const batchReceived = (await rpc.getBalance(batchTo)) - batchToBefore;
  assert.equal(
    batchReceived,
    batchPayout.args.assets - fee("withdraw"),
    "the withdrawal arrives, less its fee",
  );
  assert.equal(aliceBefore - (await shares(alice, ETH)), withdrawn);
  assert.equal(
    carolBefore - (await shares(carol, ETH)),
    batchPay + fee("transfer"),
  );
  assert.equal(
    (await shares(bob, ETH)) - bobBefore2,
    parseEther("1.5") - fee("claim"),
  );
  await until("the batch payment's memo", async () => {
    await bob.sync();
    return (await bob.payments()).some(
      (p) =>
        p.commitment === paidInBatch!.commitment.toLowerCase() &&
        p.status === "claimable",
    )
      ? true
      : undefined;
  });
  console.log(
    `   ${batchReceived} wei arrived; Bob's claim and his new payment are his`,
  );

  // The relayer's result over the batch: its ETH (gas spent, the withdrawal's fee earned) and
  // the fee notes it now holds, less the claim share each costs to spend.
  const executorEthChange =
    (await rpc.getBalance(executor)) +
    (await rpc.getBalance(batchSigner)) -
    executorEth;
  const executorWethChange =
    ((await weth.balanceOf(executor)) as bigint) - executorWeth;
  const feeNotes = 2n;
  const relayerResult =
    executorEthChange +
    executorWethChange +
    fee("claim") +
    fee("transfer") -
    feeNotes * claimWei;
  const batchGas = sent.map((r) => Number(r.gasUsed));
  const batchGasTotal = batchGas.reduce((a, b) => a + b, 0);
  console.log("\nBatch of 3 slots:");
  for (const [i, receipt] of sent.entries())
    console.log(
      `  ${methods[i].padEnd(28)} ${batchGas[i].toLocaleString().padStart(11)} gas  ${(((await rpc.getTransaction(receipt.hash))!.data.length - 2) / 2).toLocaleString().padStart(8)} bytes`,
    );
  console.log(
    `  ${"total".padEnd(28)} ${batchGasTotal.toLocaleString().padStart(11)} gas, ${Math.ceil(batchGasTotal / PLANNED).toLocaleString()} per slot`,
  );
  for (const slot of slots)
    console.log(
      `  ${slot.name.padEnd(9)} proved in ${(slot.proveMs / 1000).toFixed(1)} s; queued → aggregating ${(((slot.seen.aggregating ?? NaN) - slot.queuedAt) / 1000).toFixed(0)} s, → settled ${((slot.seen.settled - slot.queuedAt) / 1000).toFixed(0)} s`,
    );
  console.log(
    `  relayer: ETH ${executorEthChange}, WETH ${executorWethChange}, fee notes ${fee("claim")} + ${fee("transfer")} shares less ${feeNotes} claim shares: ${relayerResult} wei`,
  );
  assert.ok(relayerResult >= 0n, "the batch pays the relayer for its gas");
  // Gas of each receipt.
  const gas = (r: TransactionReceipt) => Number(r.gasUsed);
  const bytes = async (r: TransactionReceipt) =>
    ((await rpc.getTransaction(r.hash))!.data.length - 2) / 2;
  const budgets = env.service.runtime.actionGas;
  type Row = {
    id: string;
    label: string;
    method: string;
    action: string;
    operation?: keyof typeof budgets;
    notes: number;
    relayed: boolean;
  };
  type Gas = { gas: number; calldataBytes: number };
  const rows: (Row & { receipt: TransactionReceipt })[] = [
    {
      id: "deposit-idle",
      label: "Deposit ETH into its idle position",
      method: "SealPool.deposit",
      action: "deposit",
      notes: 0,
      relayed: false,
      receipt: (await rpc.getTransactionReceipt(deposits.at(-1)!))!,
    },
    {
      id: "commit-root",
      label: "Commit the root over new notes (inline in a spend's transaction)",
      method: "SealPool.commitRoot",
      action: "commitRoot",
      notes: 0,
      relayed: true,
      receipt: rootCommit,
    },
    {
      id: "transfer-1-relayed",
      label: "Claim a payment through the relayer (one note, fee note)",
      method: "SealPool.transact",
      action: "transfer",
      operation: "transfer",
      notes: 1,
      relayed: true,
      receipt: claim.receipts[0],
    },
    {
      id: "transfer-2-relayed",
      label: "Pay through the relayer (two notes, fee note)",
      method: "SealPool.transact",
      action: "transfer",
      operation: "transfer",
      notes: 2,
      relayed: true,
      receipt: transfer.receipts[0],
    },
    {
      id: "withdraw-2-relayed",
      label: "Withdraw through the relayer (two notes, public fee)",
      method: "SealPool.transact",
      action: "withdraw",
      operation: "withdraw",
      notes: 2,
      relayed: true,
      receipt: withdraw.receipts[0],
    },
    {
      id: "convert-idle-aave-2-relayed",
      label:
        "Convert idle ETH to Aave through the relayer (two notes, public fee)",
      method: "ConvertAdapter.convert",
      action: "convert",
      operation: "convert",
      notes: 2,
      relayed: true,
      receipt: intoAave,
    },
    {
      id: "convert-aave-idle-2-relayed",
      label:
        "Convert Aave ETH to idle through the relayer (two notes, public fee)",
      method: "ConvertAdapter.convert",
      action: "convert",
      operation: "convert",
      notes: 2,
      relayed: true,
      receipt: intoIdle,
    },
    {
      id: `consolidate-${CLAIM_BATCH}`,
      label: `Merge ${CLAIM_BATCH} notes into one`,
      method: "SealPool.consolidate",
      action: "consolidate",
      notes: CLAIM_BATCH,
      relayed: true,
      receipt: consolidation.receipts[1],
    },
  ];
  const measurements: (Row &
    Gas & {
      slots?: number;
      gasPerSlot?: number;
      transactions?: (Gas & { method: string })[];
    })[] = [];
  for (const { receipt, ...row } of rows)
    measurements.push({
      ...row,
      gas: gas(receipt),
      calldataBytes: await bytes(receipt),
    });
  // A relayed consolidation is its fee payment and the consolidation: what its quote pays for.
  measurements.push({
    id: "consolidate-relayed",
    label:
      "Merge notes through the relayer: its fee transact, then the consolidation",
    method: "SealPool.transact + SealPool.consolidate",
    action: "consolidate",
    operation: "consolidate",
    notes: 2,
    relayed: true,
    gas: consolidation.receipts.map(gas).reduce((a, b) => a + b, 0),
    calldataBytes:
      (await bytes(consolidation.receipts[0])) +
      (await bytes(consolidation.receipts[1])),
  });
  // The batch: its four transactions as one cohort, which no single operation's budget prices.
  const batchBytes = await Promise.all(sent.map(bytes));
  measurements.push({
    id: `batch-${PLANNED}`,
    label: `Settle ${PLANNED} batch slots through the relayer: the root proof's inputs and FRI, its certification, the settlement`,
    method:
      "BatchSettlement.authenticateCompact ×2 + BatchSettlement.certify + BatchSettlement.settle",
    action: "batch",
    notes: 0,
    relayed: true,
    slots: PLANNED,
    gas: batchGasTotal,
    gasPerSlot: Math.ceil(batchGasTotal / PLANNED),
    calldataBytes: batchBytes.reduce((a, b) => a + b, 0),
    transactions: methods.map((method, i) => ({
      method,
      gas: batchGas[i],
      calldataBytes: batchBytes[i],
    })),
  });
  console.log("\nGas (receipts):");
  for (const m of measurements)
    console.log(
      `  ${m.id.padEnd(22)} ${m.gas.toLocaleString().padStart(11)}  ${m.calldataBytes.toLocaleString().padStart(8)} bytes`,
    );
  // The relayer's budgets cover each operation with a quarter's headroom.
  for (const m of measurements) {
    if (!m.operation) continue;
    const budget = budgets[m.operation];
    assert.ok(
      budget !== undefined && budget >= Math.ceil(m.gas * 1.25),
      `${m.id} fits its budget with headroom`,
    );
  }

  if (rehearsal) {
    const receipt = (tx: TransactionReceipt) => ({
      hash: tx.hash,
      block: tx.blockNumber,
      blockHash: tx.blockHash,
      to: tx.to,
      status: tx.status,
      gas: gas(tx),
    });
    const commitReceipt = await rpc.getTransactionReceipt(commitTx.hash);
    assert.ok(commitReceipt && commitReceipt.status === 1);
    console.log(
      "BATCH_SETTLEMENT " +
        JSON.stringify({
          manifestSha256: rehearsal.manifestSha256,
          digest: submitted.args.digest,
          slots: slots.map(({ name, fee }) => ({ name, fee: fee.toString() })),
          settled: Number(submitted.args.settled),
          skipped: Number(submitted.args.skipped),
          payout: {
            gross: batchPayout.args.assets.toString(),
            received: batchReceived.toString(),
          },
          root: receipt(commitReceipt),
          transactions: sent.map((tx, i) => ({
            method: methods[i],
            ...receipt(tx),
            calldataBytes: batchBytes[i],
          })),
          settlementGas: batchGasTotal,
          timing,
        }),
    );
  }

  if (writeGas) {
    const files = await measuredGasSourceFiles(root);
    const version = async (tool: string) =>
      (await exec(tool, ["--version"])).stdout.match(
        /\d+\.\d+\.\d+[^\s]*/,
      )?.[0];
    const report = {
      version: 1,
      notice:
        "Measured on an Ethereum mainnet fork with real proofs from the pinned prover, submitted by the relayer (intent-service-rs) to the hash-based SealPool and ConvertAdapter. Conversions use both ETH positions. All other actions use idle ETH. A relayed consolidation is its fee transact and the consolidation. A batch row is the four BatchSettlement transactions that settle its slots.",
      measuredAt: new Date().toISOString(),
      chain: {
        kind: "anvil",
        chainId: Number(config.chainId),
        hardfork: JSON.parse(
          await readFile(
            "seal-pool/packages/contracts/deployments/profiles/ethereum.json",
            "utf8",
          ),
        ).deployment.hardfork,
        fork: {
          chainId: 1,
          block: env.stack.forkBlock,
          hash: env.stack.forkHash,
        },
        aavePool: MAINNET.aavePool,
        pool,
        positions: seal.config.positions.map((p: any) => ({
          id: p.id,
          token: p.token,
          symbol: p.symbol,
          decimals: p.decimals,
          mode: p.mode,
        })),
        forge: await version("forge"),
        anvil: await version("anvil"),
      },
      claimBatch: CLAIM_BATCH,
      sources: {
        digest: measuredGasDigest(files),
        files,
      },
      measurements,
    };
    if (measuring) {
      assert.deepEqual(
        await gasArtifacts(measuring),
        artifacts,
        "Release inputs changed while measuring",
      );
      console.log(
        "MEASURED_GAS_INPUTS " + JSON.stringify({ ...artifacts, timing }),
      );
    }
    await writeFile(
      "config/measured-gas.json",
      JSON.stringify(report, null, 2) + "\n",
    );
    console.log("\nWrote config/measured-gas.json");
  }
  console.log("\nThe relayer on the hash-based pool: every flow passed.");
}

try {
  await run();
} finally {
  await env.stop();
}
// Only remove our successful test's private scratch directory. Failed runs
// retain the logs for diagnosis and the supplied catalog stays untouched.
if (rehearsal) await rm(directory, { recursive: true, force: true });
process.exit(0);
