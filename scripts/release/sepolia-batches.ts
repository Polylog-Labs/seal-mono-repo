/** Compare direct BatchSettlement calls with finalized pool events. Never print a row or a raw RPC error. */
import { isDeepStrictEqual } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { resolve } from "node:path";
import {
  FetchRequest,
  Interface,
  JsonRpcProvider,
  Transaction,
  dataLength,
  getAddress,
  getBytes,
  isHexString,
  keccak256,
  type Log,
} from "ethers";
import config from "../../config/sepolia/testnet-config.json" with { type: "json" };
import poolAbi from "../../seal-pool/packages/sdk/src/abi/SealPool.json" with { type: "json" };
import settlementAbi from "../../seal-pool/packages/sdk/src/abi/BatchSettlement.json" with { type: "json" };

const pool = getAddress(config.sealPool.pool);
const settlement = getAddress(config.sealPool.batchSettlement);
const events = new Interface(poolAbi);
export const calls = new Interface(settlementAbi);
const submitted = events.getEvent("BatchSubmitted")!.topicHash;
export const chainId = 11155111;
const rowBytes = 304;
type Event = Pick<Log, "address" | "data" | "topics">;

export class EvidenceError extends Error {}
export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new EvidenceError(message);
}

// BatchSettlement.settle repeats the single padding witness to fill a 16-row root.
function unpack(packed: string, count: number) {
  const bytes = Buffer.from(getBytes(packed));
  check(
    count >= 1 &&
      count <= 16 &&
      bytes.length === rowBytes * Math.min(count + 1, 16),
    "Invalid row count or length",
  );
  const full = Buffer.alloc(16 * rowBytes);
  bytes.copy(full);
  if (count < 16) {
    const padding = bytes.subarray(count * rowBytes);
    check(
      padding.subarray(48 * 4).every((byte) => byte === 0),
      "Invalid padding",
    );
    full.fill(padding, count * rowBytes);
  }
  return { bytes, digest: keccak256(full) };
}

// BatchSettlement._decode reads little-endian Montgomery words. TransactPV
// concatenates digest limbs high first, but assets and shares low first.
function row(bytes: Buffer, slot: number) {
  const prime = 2_130_706_433n;
  const values = Array.from({ length: 76 }, (_, index) => {
    const word = BigInt(bytes.readUInt32LE(slot * rowBytes + index * 4));
    check(word < prime, "Noncanonical public value");
    return (word * 1_057_030_144n) % prime;
  });
  const digest = (at: number) =>
    values.slice(at, at + 8).reduce((d, x) => (d << 32n) | x, 0n);
  const limbs = (start: number, count: number, bits: bigint) =>
    values.slice(start, start + count).reduceRight((n, x) => {
      check(x < 1n << bits, "Noncanonical payout limb");
      return (n << bits) | x;
    }, 0n);
  return {
    digests: [8, 16, 24, 32, 40].map(digest),
    positionId: limbs(48, 6, 27n),
    shares: limbs(54, 8, 16n),
  };
}

export function decodeSettlement(data: string) {
  const {
    pool: target,
    proof,
    packed,
    slots,
  } = calls.decodeFunctionData("settle", data);
  check(target === pool, "Incorrect settlement pool");
  return { proof, slots, ...unpack(packed, slots.length) };
}

export function checkSettlement(data: string, logs: readonly Event[]) {
  const { slots, bytes, digest } = decodeSettlement(data);
  const outcomes = logs
    .filter((l) => l.address === pool)
    .map((log) => {
      const parsed = events.parseLog(log);
      check(parsed, "Unknown pool event");
      return parsed;
    });
  const summary = outcomes.pop();
  check(
    summary?.name === "BatchSubmitted" && summary.args.digest === digest,
    "Missing or incorrect settlement digest",
  );
  const rows = outcomes.filter(
    (e) => e.name !== "RootCommitted" && e.name !== "PayoutDeferred",
  );
  const deferred = outcomes.filter((e) => e.name === "PayoutDeferred").length;
  let skipped = 0,
    payouts = 0,
    withFee = 0;
  for (const [i, slot] of slots.entries()) {
    const input = row(bytes, i);
    const event = rows.shift();
    if (event?.name === "BatchSlotSkipped") {
      const { slot: index, reason } = event.args;
      check(
        index === BigInt(i) && reason >= 1n && reason <= 5n,
        "Incorrect skipped slot or reason",
      );
      skipped++;
      continue;
    }
    check(
      event?.name === "Transact" &&
        input.digests.every((d, j) => d === BigInt(event.args[j])) &&
        event.args.memoHash === slot.memoHash &&
        event.args.hint === slot.hint,
      "Missing or mismatched transfer",
    );
    if (input.shares === 0n) {
      check(
        input.positionId === 0n && slot.fee === 0n,
        "Unexpected asset or fee",
      );
      continue;
    }
    const payout = rows.shift();
    check(
      payout?.name === "Payout" &&
        payout.args.positionId === input.positionId &&
        payout.args.shares === input.shares &&
        payout.args.assets >= slot.fee &&
        payout.args.recipient === slot.recipient &&
        payout.args.relayer === slot.relayer &&
        payout.args.fee === slot.fee,
      "Missing or mismatched payout",
    );
    payouts++;
    if (slot.fee > 0n) withFee++;
  }
  const settled = slots.length - skipped;
  check(
    rows.length === 0 &&
      summary.args.settled === BigInt(settled) &&
      summary.args.skipped === BigInt(skipped) &&
      deferred <= 2 * payouts,
    "Inconsistent batch totals",
  );
  return { settled, skipped, payouts, withFee, deferred };
}

type Reader = Pick<
  JsonRpcProvider,
  | "getBlock"
  | "getLogs"
  | "getTransaction"
  | "getTransactionReceipt"
  | "getNetwork"
>;

// History may be missing on one backend behind a public RPC. Retry only absent
// responses or request failures. Never retry a mismatched block, receipt or log.
export async function read<T>(
  name: string,
  request: () => Promise<T | null>,
): Promise<T> {
  for (let attempt = 0; attempt < 8; attempt++) {
    if (attempt) await delay(Math.min(250 * attempt, 1000));
    const value = await request().catch(() => null);
    if (value != null) return value;
  }
  throw new EvidenceError("Missing RPC evidence for " + name);
}

/** Require the signed transaction and every receipt log to belong to the same canonical block. */
export async function readDirect(rpc: Reader, hash: string) {
  const tx = await read("getTransaction", () => rpc.getTransaction(hash));
  const { blockNumber, blockHash, index } = tx;
  check(
    tx.hash === hash &&
      tx.chainId === BigInt(chainId) &&
      blockNumber !== null &&
      blockNumber >= config.sealPool.deploymentBlock &&
      isHexString(blockHash, 32) &&
      tx.to === settlement,
    "Expected a direct BatchSettlement transaction",
  );
  const block = await read("getBlock", () => rpc.getBlock(blockNumber));
  check(
    block.number === blockNumber &&
      block.hash === blockHash &&
      block.transactions[index] === hash,
    "Settlement missing from canonical block",
  );
  // Re-encode the signed transaction, including its calldata, before counting bytes.
  const signed = Transaction.from(tx);
  check(
    signed.hash === hash && signed.from === tx.from,
    "Signed transaction mismatch",
  );
  const receipt = await read("getTransactionReceipt", () =>
    rpc.getTransactionReceipt(hash),
  );
  check(
    receipt.hash === hash &&
      receipt.status === 1 &&
      receipt.gasUsed > 0n &&
      receipt.gasUsed <= tx.gasLimit &&
      receipt.to === settlement &&
      receipt.blockHash === blockHash &&
      receipt.blockNumber === blockNumber &&
      receipt.index === index &&
      receipt.from === tx.from,
    "Missing or inconsistent settlement receipt",
  );
  let previous = -1;
  for (const entry of receipt.logs) {
    check(
      !entry.removed &&
        entry.transactionHash === hash &&
        entry.transactionIndex === index &&
        entry.blockNumber === blockNumber &&
        entry.blockHash === blockHash &&
        entry.index > previous,
      "Inconsistent receipt log",
    );
    previous = entry.index;
  }
  return {
    tx,
    receipt,
    baseFee: block.baseFeePerGas,
    blockNumber,
    blockHash,
    signedBytes: dataLength(signed.serialized),
  };
}

async function readSettlement(rpc: Reader, log: Log) {
  const {
    blockNumber,
    blockHash,
    transactionHash: hash,
    transactionIndex: index,
  } = log;
  const { tx, receipt, signedBytes } = await readDirect(rpc, hash);
  check(
    tx.blockHash === blockHash &&
      tx.blockNumber === blockNumber &&
      tx.index === index,
    "Submission log differs from transaction",
  );
  const last = receipt.logs.filter((entry) => entry.address === pool).at(-1);
  check(
    last?.index === log.index &&
      last.data === log.data &&
      isDeepStrictEqual(last.topics, log.topics),
    "Submission log differs from receipt",
  );
  const totals = checkSettlement(tx.data, receipt.logs);
  return {
    hash,
    blockHash,
    index,
    blockNumber,
    logIndex: log.index,
    // Compare the complete pool event stream across providers, including skips and deferred payouts.
    events: receipt.logs
      .filter((l) => l.address === pool)
      .map((l) => [l.index, l.topics, l.data]),
    gas: receipt.gasUsed,
    signedBytes,
    ...totals,
  };
}

async function scan(rpc: Reader, from: number, to: number) {
  check(
    (await rpc.getNetwork()).chainId === BigInt(chainId),
    "Expected Sepolia",
  );
  const finalized = await read("getBlock", () => rpc.getBlock("finalized"));
  check(
    finalized.number >= to && isHexString(finalized.hash, 32),
    "End block is not finalized",
  );
  const anchor = await read("getBlock", () => rpc.getBlock(to));
  check(
    anchor.number === to &&
      isHexString(anchor.hash, 32) &&
      (finalized.number > to || finalized.hash === anchor.hash),
    "Missing end block",
  );
  const batches = [];
  const seen = new Set<string>();
  // Keep eth_getLogs within the configured Sepolia fallback's range limit.
  const pageSize = 1_000;
  for (let lo = from; lo <= to; lo += pageSize) {
    const hi = Math.min(lo + pageSize - 1, to);
    const logs = await read("settlement logs", () =>
      rpc.getLogs({
        address: pool,
        topics: [submitted],
        fromBlock: lo,
        toBlock: hi,
      }),
    );
    for (const log of logs) {
      check(
        !log.removed &&
          log.address === pool &&
          log.topics[0] === submitted &&
          log.blockNumber >= lo &&
          log.blockNumber <= hi &&
          !seen.has(log.transactionHash),
        "Duplicate or unexpected submission log",
      );
      seen.add(log.transactionHash);
      batches.push(await readSettlement(rpc, log));
    }
  }
  check(
    (await read("end block", () => rpc.getBlock(to))).hash === anchor.hash,
    "End block changed during scan",
  );
  batches.sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index);
  return { blockHash: anchor.hash, batches };
}

export async function compareBatches(
  first: Reader,
  second: Reader,
  from: number,
  to: number,
) {
  check(
    Number.isSafeInteger(from) &&
      Number.isSafeInteger(to) &&
      from >= config.sealPool.deploymentBlock &&
      to >= from &&
      to - from < 50_000,
    "Expected an inclusive range of 1 to 50,000 blocks since deployment",
  );
  check(
    config.chainId === chainId &&
      config.sealPool.chainId === chainId &&
      new URL(config.rpcUrl).origin !== new URL(config.rpcFallbacks[0]).origin,
    "Expected two distinct configured Sepolia providers",
  );
  const a = await scan(first, from, to);
  const b = await scan(second, from, to);
  check(
    isDeepStrictEqual(a, b),
    "RPC providers disagree on finalized batch evidence",
  );
  check(a.batches.length > 0, "No settlement evidence in this range");
  const totals = {
    settled: 0,
    skipped: 0,
    payouts: 0,
    withFee: 0,
    deferred: 0,
    signedBytes: 0,
  };
  let gas = 0n;
  for (const batch of a.batches) {
    for (const key of Object.keys(totals) as (keyof typeof totals)[])
      totals[key] += batch[key];
    gas += batch.gas;
  }
  return {
    chainId,
    from,
    to,
    blockHash: a.blockHash,
    batches: a.batches.length,
    ...totals,
    gasUsed: gas.toString(),
  };
}

export function provider(url: string) {
  const request = new FetchRequest(url);
  request.timeout = 20_000;
  return new JsonRpcProvider(request, undefined, {
    batchMaxCount: 1,
    cacheTimeout: -1,
  });
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args.some((arg) => !/^[1-9][0-9]*$/.test(arg))) {
    console.error("Usage: just check-sepolia-batches FROM_BLOCK TO_BLOCK");
    process.exitCode = 2;
  } else {
    const first = provider(config.rpcUrl);
    const second = provider(config.rpcFallbacks[0]);
    try {
      const result = await compareBatches(
        first,
        second,
        Number(args[0]),
        Number(args[1]),
      );
      console.log(JSON.stringify(result, null, 2));
    } catch (error) {
      console.error(
        error instanceof EvidenceError
          ? error.message
          : "Could not verify Sepolia batch evidence",
      );
      process.exitCode = 1;
    } finally {
      first.destroy();
      second.destroy();
    }
  }
}
