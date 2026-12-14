/** Exercise the profitable Rust batch queue on an Ethereum fork with the shipped wallet prover. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  Contract,
  Interface,
  Mnemonic,
  Wallet,
  ZeroAddress,
  dataLength,
  getAddress,
  parseUnits,
  JsonRpcProvider,
  keccak256,
} from "ethers";
import {
  BATCH_TIERS,
  BATCH_WINDOWS,
  isBatchTier,
  PositionWallet,
  SEAL_POOL,
  batchQuote,
  nodeProve,
  relayClient,
  type BatchTier,
  type StarkHelpers,
} from "@seal-pool/sdk/stark";
import batchAbi from "../../../seal-pool/packages/sdk/src/abi/BatchSettlement.json" with { type: "json" };
import { readEthereumCreations } from "../../lib/ethereum-creations.ts";
import { ethereumLaunchPositions } from "../../lib/ethereum-listings.ts";
import {
  measuredGasDigest,
  measuredGasSourceFiles,
} from "../../lib/measured-gas-sources.ts";
import { batchLimits } from "../../lib/batch-cgroup.ts";
import { devKey, startForkEnvironment } from "../../lib/position-fork.ts";
import { settlementWaitMs } from "../support/batch-timeouts.ts";
import { checkBatchExpiry } from "./batch-expiry.ts";
import {
  batchArtifacts,
  batchHost,
  batchRehearsal,
  batchTiming,
} from "../../lib/batch-qualification.ts";

const settlement = new Interface(batchAbi);
type Fork = Awaited<ReturnType<typeof startForkEnvironment>>;
type Prover = StarkHelpers & Parameters<typeof nodeProve>[0];

interface Holder {
  wallet: PositionWallet;
  position: ReturnType<typeof ethereumLaunchPositions>[number];
  deposit: Awaited<ReturnType<PositionWallet["deposit"]>>;
}

interface Queued extends Holder {
  recipient: string;
  shares: bigint;
  quote: NonNullable<ReturnType<typeof batchQuote>>;
  nullifiers: readonly string[];
  inFlightId: string;
}

interface SettlementReceipt {
  method: string;
  hash: string;
  block: number;
  blockHash: string;
  gas: number;
  calldataBytes: number;
  signedBytes: number;
}

export interface MixedBatch {
  tier: BatchTier;
  rootCommit: { hash: string; gas: number };
  digest: string;
  gas: number;
  quotedGas: number;
  timing?: ReturnType<typeof batchTiming>;
  expiryCheck?: Awaited<ReturnType<typeof checkBatchExpiry>>;
  transactions: SettlementReceipt[];
  actions: {
    symbol: string;
    mode: string;
    deposit: string;
    recipient: string;
    shares: string;
    assets: string;
    fee: string;
    received: string;
    quotedGas: number;
    nullifiers: readonly string[];
  }[];
}

async function readTransactions(
  rpc: JsonRpcProvider,
  signer: string,
  target: string,
  start: number,
  end: number,
) {
  const transactions: SettlementReceipt[] = [];
  for (let block = start + 1; block <= end; block++) {
    const mined = await rpc.getBlock(block, true);
    assert.ok(mined?.hash);
    for (const tx of mined.prefetchedTransactions) {
      if (getAddress(tx.from) !== signer) continue;
      assert.equal(tx.to, target);
      const receipt = await rpc.getTransactionReceipt(tx.hash);
      assert.ok(
        receipt && receipt.status === 1 && receipt.blockHash === mined.hash,
      );
      assert.ok(receipt.gasUsed > 0n && receipt.gasUsed <= 16_777_216n);
      const call = settlement.parseTransaction({ data: tx.data });
      assert.ok(call);
      const method =
        call.name === "authenticateCompact"
          ? call.args[0]
            ? "authenticateCompact(fri)"
            : "authenticateCompact(inputs)"
          : call.name;
      const raw = await rpc.send("eth_getRawTransactionByHash", [tx.hash]);
      assert.equal(keccak256(raw), tx.hash);
      transactions.push({
        method,
        hash: tx.hash,
        block,
        blockHash: mined.hash,
        gas: Number(receipt.gasUsed),
        calldataBytes: dataLength(tx.data),
        signedBytes: dataLength(raw),
      });
    }
  }
  assert.deepEqual(
    transactions.map((tx) => tx.method),
    [
      "authenticateCompact(inputs)",
      "authenticateCompact(fri)",
      "certify",
      "settle",
    ],
  );
  return transactions;
}

function positionsFor(tier: BatchTier) {
  // Two reserve redemptions are the maximum allowed in one settlement.
  const launch = ethereumLaunchPositions();
  const first = tier === 4 ? "ETH" : "USDT";
  const rest = tier === 4 ? ["WETH", "ETH"] : ["WETH", "ETH", "WBTC", "wstETH"];
  return Array.from({ length: tier }, (_, index) => {
    const symbol =
      index === 0
        ? first
        : index === 1
          ? "USDC"
          : rest[(index - 2) % rest.length];
    const mode = index < 2 ? "aave" : "idle";
    const position = launch.find((p) => p.symbol === symbol && p.mode === mode);
    assert.ok(position, `Missing launch position ${symbol} ${mode}`);
    return position;
  });
}

async function measure(env: Fork, tiers: readonly BatchTier[], output: string) {
  const { rpc, config, sealPool, service } = env;
  const { pool, batchSettlement } = sealPool.contracts;
  const pkg = resolve("releases/prover/seal-wasm/pkg");
  const wasm = await import(pathToFileURL(resolve(pkg, "seal_wasm.js")).href);
  wasm.initSync({ module: await readFile(resolve(pkg, "seal_wasm_bg.wasm")) });
  const helpers = wasm as Prover;
  const prove = nodeProve(helpers);
  const depositor = new Wallet(devKey(5), rpc);
  const poolContract = new Contract(pool, SEAL_POOL, depositor);
  const chainId = BigInt(config.chainId);
  assert.equal(chainId, 31337n);
  const sourceDigest = measuredGasDigest(
    await measuredGasSourceFiles(process.cwd()),
  );
  const client = relayClient({ url: service.url, chainId, pool });
  const info = await (await fetch(new URL("relay/info", service.url))).json();
  assert.equal(getAddress(info.pool), getAddress(pool));
  assert.equal(service.runtime.mode, "profitable");
  const windows = BATCH_WINDOWS.filter((w) => info.batch.windows.includes(w));
  assert.deepEqual(windows, info.batch.windows);
  assert.ok(windows.length, "No usable batch window");
  if (expiry)
    assert.ok(
      windows.includes(3600) && windows.includes(14400),
      "Expiry rehearsal needs the one-hour and four-hour windows",
    );
  const signer = getAddress(info.batch.signer);
  const executor = getAddress(info.relayer);
  const batches: MixedBatch[] = [];
  for (const tier of tiers) {
    const holders: Holder[] = [];
    for (const position of positionsFor(tier)) {
      const wallet = new PositionWallet({
        chainId,
        pool,
        deploymentBlock: sealPool.config.deploymentBlock,
        positions: sealPool.config.positions,
        rpc,
        helpers,
        prove,
        memos: client.memos,
        words: Mnemonic.fromEntropy(randomBytes(32)).phrase,
        save: async () => {},
        pollMilliseconds: 500,
      });
      const units =
        position.decimals === 6
          ? "1000"
          : position.symbol === "WBTC"
            ? "0.1"
            : "1";
      const deposit = await wallet.deposit(
        depositor,
        position.id,
        parseUnits(units, position.decimals),
        1n,
      );
      console.log(
        `Tier ${tier} deposit ${position.symbol} ${position.mode} in ${deposit.transactionHash}`,
      );
      holders.push({ wallet, position, deposit });
    }
    const root = await (await poolContract.commitRoot()).wait();
    assert.ok(root && root.status === 1);
    for (const { position } of holders) {
      if (position.mode !== "aave" || position.token === ZeroAddress) continue;
      const underlying = new Contract(
        position.token,
        ["function balanceOf(address) view returns(uint256)"],
        rpc,
      );
      assert.equal(
        await underlying.balanceOf(pool),
        0n,
        "Aave payout must work with no idle underlying",
      );
    }
    // Stabilize only the local base fee so the initial tier still covers the batch after queuing.
    await rpc.send("anvil_setNextBlockBaseFeePerGas", ["0x1"]);
    await rpc.send("evm_mine", []);
    const beforeQueue = expiry ? await rpc.send("evm_snapshot", []) : undefined;
    const slots: Queued[] = [];
    for (const { wallet, position, deposit } of holders) {
      const recipient = Wallet.createRandom().address;
      // Give just one holder the one-hour deadline for the expiry rehearsal.
      const window = expiry && slots.length > 0 ? 14_400 : windows[0];
      const quote = batchQuote(
        await client.batchQuotes("withdraw", position.id),
        tier,
        window,
      );
      assert.ok(quote && !quote.newRoot && quote.tier === tier);
      const shares = deposit.shares / 2n;
      const sent = await wallet.withdraw(
        undefined,
        position.id,
        shares,
        recipient,
        1n,
        client.relay(quote, { timeoutSeconds: window }),
      );
      assert.equal(sent.proof.method, "batch");
      assert.equal(sent.batch?.quoteId, quote.id);
      assert.ok(sent.batch && sent.batch.status?.state === "queued");
      slots.push({
        wallet,
        position,
        deposit,
        recipient,
        shares,
        quote,
        nullifiers: sent.proof.nf,
        inFlightId: sent.batch.inFlightId,
      });
      console.log(`Tier ${tier} queued ${slots.length}/${tier}`);
    }

    // The test wait is independent of the service's per-attempt proving deadline.
    const signal = AbortSignal.timeout(
      settlementWaitMs(qualification?.batch.aggregateTimeoutSeconds),
    );
    const finals = await Promise.all(
      slots.map(({ wallet, inFlightId }, index) =>
        wallet.followBatch(inFlightId, client, {
          signal,
          pollMilliseconds: 3000,
          onStatus: (status) => {
            if (index === 0)
              console.log(
                `Tier ${tier} ${status.state} ${status.reason ?? ""}`,
              );
          },
        }),
      ),
    );
    const hash = finals[0].transactionHash;
    assert.ok(
      hash &&
        finals.every(
          (s) => s.state === "settled" && s.transactionHash === hash,
        ),
      "All wallets must confirm the same settlement",
    );
    const receipt = await rpc.getTransactionReceipt(hash);
    assert.ok(receipt && receipt.status === 1);
    const block = receipt.blockNumber;
    const transactions = await readTransactions(
      rpc,
      signer,
      getAddress(batchSettlement),
      root.blockNumber,
      block,
    );
    assert.equal(transactions.at(-1)?.hash, hash);
    const events = receipt.logs
      .filter((l) => l.address === getAddress(pool))
      .map((l) => SEAL_POOL.parseLog(l));
    const batch = events.find((e) => e?.name === "BatchSubmitted");
    assert.ok(
      batch && batch.args.settled === BigInt(tier) && batch.args.skipped === 0n,
    );
    const payouts = events.filter((e) => e?.name === "Payout");
    assert.equal(payouts.length, tier);
    assert.equal(new Set(slots.flatMap((s) => s.nullifiers)).size, 2 * tier);
    const actions: MixedBatch["actions"] = [];
    for (const {
      wallet,
      deposit,
      position,
      recipient,
      shares,
      quote,
      nullifiers,
    } of slots) {
      const payout = payouts.find((e) => e?.args.recipient === recipient);
      assert.ok(payout);
      assert.equal(payout.args.positionId, BigInt(position.id));
      assert.equal(payout.args.shares, shares);
      assert.equal(payout.args.fee, BigInt(quote.fee));
      assert.equal(payout.args.relayer, executor);
      const balance = (blockTag: number): Promise<bigint> =>
        position.token === ZeroAddress
          ? rpc.getBalance(recipient, blockTag)
          : new Contract(
              position.token,
              ["function balanceOf(address) view returns(uint256)"],
              rpc,
            ).balanceOf(recipient, { blockTag });
      const received = (await balance(block)) - (await balance(block - 1));
      assert.ok(received > 0n);
      assert.equal(received, payout.args.assets - BigInt(quote.fee));
      for (const nf of nullifiers) {
        assert.equal(
          await poolContract.nullifierSpent(nf, { blockTag: block - 1 }),
          false,
        );
        assert.equal(
          await poolContract.nullifierSpent(nf, { blockTag: block }),
          true,
        );
      }
      const remaining = (await wallet.balances()).find(
        (b) => b.position.id === position.id,
      );
      assert.equal(remaining?.shares, deposit.shares - shares);
      const quotedGas = Number(quote.networkCost.gas);
      assert.ok(Number.isSafeInteger(quotedGas) && quotedGas > 0);
      actions.push({
        symbol: position.symbol,
        mode: position.mode,
        deposit: deposit.transactionHash,
        recipient,
        shares: shares.toString(),
        assets: payout.args.assets.toString(),
        fee: quote.fee,
        received: received.toString(),
        quotedGas,
        nullifiers,
      });
    }
    const gas = transactions.reduce((sum, tx) => sum + tx.gas, 0);
    const quotedGas = actions.reduce(
      (sum, action) => sum + action.quotedGas,
      0,
    );
    assert.ok(
      gas + Number(root.gasUsed) <= quotedGas,
      "The quoted gas must cover the batch and root commit",
    );
    let timing;
    if (qualification) {
      assert.deepEqual(
        await batchArtifacts(qualification),
        artifacts,
        "Qualification inputs changed during the run",
      );
      assert.deepEqual(
        await batchLimits(),
        host?.cgroupV2,
        "Cgroup limits changed during qualification",
      );
      timing = batchTiming(
        await readFile(
          resolve(directory, "service/intent-service.log"),
          "utf8",
        ),
        transactions,
        windows,
      );
      assert.equal(
        timing.aggregateTimeoutSeconds,
        qualification.batch.aggregateTimeoutSeconds ?? 1800,
      );
      if (qualification.batch.threads !== undefined)
        assert.equal(timing.threads, qualification.batch.threads);
    }
    let expiryCheck;
    if (expiry) {
      const tx = await rpc.getTransaction(hash);
      assert.ok(tx && tx.to === getAddress(batchSettlement));
      const call = settlement.parseTransaction({ data: tx.data });
      assert.ok(call && call.name === "settle");
      assert.equal(call.args.proof, "0x");
      const ordered = Array.from(
        call.args.slots as readonly { recipient: string; expiry: bigint }[],
        (row) => {
          const slot = slots.find((s) => s.recipient === row.recipient);
          assert.ok(slot);
          assert.equal(row.expiry, BigInt(slot.quote.deadline));
          return {
            token: slot.position.token,
            positionId: String(slot.position.id),
            recipient: slot.recipient,
            nullifiers: slot.nullifiers,
            shares: slot.shares,
            fee: BigInt(slot.quote.fee),
            expiry: row.expiry,
          };
        },
      );
      assert.equal(new Set(ordered.map((s) => s.recipient)).size, tier);
      const proofs = await Promise.all(
        transactions.slice(0, -1).map(async ({ hash }) => {
          const signed = await rpc.getTransaction(hash);
          assert.ok(signed && signed.to === tx.to);
          return signed.data;
        }),
      );
      // This is the last operation on this disposable fork. Stop the single
      // signer before returning to the deposited, unspent state.
      await service.stop();
      expiryCheck = await checkBatchExpiry({
        beforeQueue,
        proofs,
        rpcUrl: env.stack.rpcUrl,
        pool,
        executor,
        settlement: tx,
        digest: batch.args.digest,
        slots: ordered,
      });
      console.log(
        "Expiry boundary passed, four payouts at expiry, three one second later",
      );
    }
    batches.push({
      tier,
      timing,
      expiryCheck,
      rootCommit: { hash: root.hash, gas: Number(root.gasUsed) },
      digest: batch.args.digest,
      gas,
      quotedGas,
      transactions,
      actions,
    });
    await writeFile(
      output + ".partial",
      JSON.stringify(
        {
          environment: "Ethereum fork",
          artifacts,
          host,
          chainId: config.chainId,
          sourceDigest,
          fork: {
            chainId: config.fork.chainId,
            blockNumber: config.fork.blockNumber,
            blockHash: config.fork.blockHash,
          },
          pool,
          batchSettlement,
          signer,
          executor,
          batches,
        },
        null,
        2,
      ) + "\n",
    );
    console.log(
      `Tier ${tier} passed, ${gas} gas, ${Math.ceil(gas / tier)} gas per withdrawal`,
    );
  }
  await rename(output + ".partial", output);
  console.log(`Wrote ${output}`);
}

const {
  values: { tier, block, expiry, binaries, threads, timeout, scratch },
} = parseArgs({
  options: {
    binaries: { type: "string" },
    threads: { type: "string" },
    timeout: { type: "string" },
    scratch: { type: "string" },
    tier: { type: "string" },
    block: { type: "string" },
    expiry: { type: "boolean", default: false },
  },
});
assert.ok(
  !expiry || tier === undefined || tier === "4",
  "Use --expiry with tier 4",
);
const tiers = expiry ? [4] : tier === undefined ? BATCH_TIERS : [Number(tier)];
assert.ok(tiers.every(isBatchTier), "Use --tier 4, 8 or 16");
assert.ok(
  binaries || [threads, timeout, scratch].every((v) => v === undefined),
  "Supply --binaries to qualify a specific configuration",
);
const qualification = binaries
  ? batchRehearsal(binaries, threads, timeout, scratch)
  : undefined;
const artifacts = qualification && (await batchArtifacts(qualification));
const host = qualification && (await batchHost(qualification));
const upstream = process.env.ETHEREUM_MAINNET_RPC;
assert.ok(upstream, "Set ETHEREUM_MAINNET_RPC to an Ethereum archive RPC.");
const source = new JsonRpcProvider(upstream, 1, { staticNetwork: true });
const directory = resolve(".local/ethereum-mixed-batches");
const reports = resolve(".local/batch-reports");
if (qualification) await mkdir(reports, { recursive: true, mode: 0o700 });
const output = qualification
  ? resolve(
      reports,
      `${Date.now()}-${expiry ? "expiry" : "mixed"}-${tiers.join("-")}.json`,
    )
  : resolve(directory, expiry ? "expiry-receipts.json" : "receipts.json");
try {
  assert.equal(BigInt(await source.send("eth_chainId", [])), 1n);
  const number = block === undefined ? "finalized" : Number(block);
  assert.ok(
    number === "finalized" || (Number.isSafeInteger(number) && number > 0),
  );
  const fork = await source.getBlock(number);
  assert.ok(fork?.hash, "Ethereum fork block unavailable");
  await readEthereumCreations(process.cwd());
  const env = await startForkEnvironment(directory, {
    web: false,
    traceBatchTiming: true,
    maker: "off",
    upstream,
    batchRehearsal: qualification,
    block: fork.number,
  });
  try {
    assert.equal(env.stack.forkHash, fork.hash);
    await measure(env, tiers, output);
  } finally {
    await env.stop();
  }
} finally {
  source.destroy();
}
